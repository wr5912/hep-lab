import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { interruptImageSwitch, selectedImageMatchesInspection } from './image-support.mts'

test('元数据选择合同只核对真实选中ID和实际架构，提醒不会被当成拒绝或候选回执', () => {
  const actual = { Id: 'sha256:' + 'a'.repeat(64), Architecture: 'arm64' }
  const selected = { id: actual.Id, arch: actual.Architecture }
  assert.equal(selectedImageMatchesInspection({ selected, warnings: ['架构记录不同', '构建指纹缺失'] }, actual), true)
  assert.equal(selectedImageMatchesInspection({ candidate: selected, selected: null, warnings: ['未选择'] }, actual), false)
  assert.equal(selectedImageMatchesInspection({ selected: { ...selected, id: 'sha256:' + 'b'.repeat(64) } }, actual), false)
  assert.equal(selectedImageMatchesInspection({ selected: { ...selected, arch: 'amd64' } }, actual), false)
  assert.equal(selectedImageMatchesInspection({}, {}), false)
})

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'hep-image-interruption-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  return { directory, receipt: join(directory, 'runtime-image-switch.json'), marker: join(directory, 'marker'),
    image: 'sha256:' + 'a'.repeat(64) }
}

test('观察本次真实切换回执后终止整个命令组，不改写产品回执', async t => {
  const f = fixture(t)
  const script = `const fs=require('node:fs'),{spawn}=require('node:child_process');
const receipt=JSON.stringify({status:'switching',image:{image_id:process.argv[2]},started_at:'current-operation',previous_manifest:{apiKey:'private-fixture-key'},home_snapshot:{path:'private-fixture-home'}});
const child=spawn(process.execPath,['-e',\`const fs=require('node:fs');setInterval(()=>fs.appendFileSync(process.argv[1],'x'),10)\`,process.argv[3]],{stdio:'ignore'});
const ready=setInterval(()=>{if(!fs.existsSync(process.argv[3]))return;clearInterval(ready);fs.writeFileSync(process.argv[1],receipt)},10);setInterval(()=>{},100);`
  const result = await interruptImageSwitch({ executable: process.execPath,
    args: ['-e', script, f.receipt, f.image, f.marker], cwd: f.directory, env: process.env,
    receiptFile: f.receipt, imageId: f.image, timeoutMs: 3000 })
  assert.equal(result.signal, 'SIGKILL')
  assert.equal(result.timed_out, false)
  assert.equal(result.observed.started_at, 'current-operation')
  assert.equal('previous_manifest' in result.observed, false)
  assert.equal('home_snapshot' in result.observed, false)
  assert.ok(!JSON.stringify(result).includes('private-fixture-key'))
  assert.ok(result.pid > 1 && result.interrupted_at)
  const receipt = readFileSync(f.receipt), before = readFileSync(f.marker)
  await new Promise(done => setTimeout(done, 100))
  assert.deepEqual(readFileSync(f.marker), before, '孙进程也已结束，不能继续写入')
  assert.deepEqual(readFileSync(f.receipt), receipt, '测试侧只读取产品回执')
})

test('同目标旧pending不能充当本次中断证据，超时终止私有命令并保留旧回执', async t => {
  const f = fixture(t), old = JSON.stringify({ status: 'switching', image: { image_id: f.image }, started_at: 'previous-operation' })
  writeFileSync(f.receipt, old)
  const result = await interruptImageSwitch({ executable: process.execPath, args: ['-e', 'setInterval(()=>{},100)'],
    cwd: f.directory, env: process.env, receiptFile: f.receipt, imageId: f.image, timeoutMs: 150 })
  assert.equal(result.timed_out, true)
  assert.equal(result.observed, undefined)
  assert.equal(result.interrupted_at, undefined)
  assert.equal(result.signal, 'SIGKILL')
  assert.equal(readFileSync(f.receipt, 'utf8'), old)
})

test('真实命令提前失败保留退出码与stderr，不能报告已中断切换', async t => {
  const f = fixture(t)
  const result = await interruptImageSwitch({ executable: process.execPath,
    args: ['-e', 'console.error("fixture-native-failure");process.exit(73)'], cwd: f.directory,
    env: process.env, receiptFile: f.receipt, imageId: f.image, timeoutMs: 3000 })
  assert.equal(result.code, 73)
  assert.equal(result.signal, null)
  assert.equal(result.observed, undefined)
  assert.equal(result.timed_out, false)
  assert.equal(result.stderr, 'fixture-native-failure')
})
