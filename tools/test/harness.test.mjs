import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { freezeInstanceBaseline, runHarnessCommand } from './harness-support.mts'

test('首次HOME、端口与镜像成为固定基线，后续变化失败且不覆盖原证据', async t => {
  const initial = { home_directory: '/private/first-home', port: 18502, image_id: 'sha256:fixture-image' }
  const baseline = {}
  freezeInstanceBaseline(baseline, initial)
  const frozen = structuredClone(baseline)
  freezeInstanceBaseline(baseline, { ...initial })
  assert.deepEqual(baseline, frozen)
  for (const [field, changed] of [['home_directory', '/private/different-home'], ['port', 18503], ['image_id', 'sha256:different-image']]) {
    await t.test(field, () => {
      assert.throws(() => freezeInstanceBaseline(baseline, { ...initial, [field]: changed }), /首次观测/)
      assert.deepEqual(baseline, frozen)
    })
  }
})

function active(pid) {
  try {
    const fields = readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1]
    return !fields.startsWith('Z ')
  } catch (error) {
    if (error.code === 'ENOENT') return false
    try { process.kill(pid, 0); return true } catch { return false }
  }
}
const waitFor = async predicate => {
  const deadline = Date.now() + 5000
  while (!predicate()) {
    assert.ok(Date.now() < deadline, '等待私有进程夹具就绪超时')
    await new Promise(done => setTimeout(done, 20))
  }
}
function processTree(t, leaderExits) {
  const root = mkdtempSync(join(tmpdir(), 'harness-command-'))
  const pidFile = role => join(root, role + '.pid')
  const marker = join(root, 'late-resource-write')
  const grandchild = `
    const {writeFileSync}=require('node:fs');
    process.on('SIGTERM',()=>{});
    writeFileSync(${JSON.stringify(pidFile('grandchild'))},String(process.pid));
    setTimeout(()=>writeFileSync(${JSON.stringify(marker)},'command-still-running'),15000);
    setInterval(()=>{},1000);
  `
  const middle = `
    const {spawn}=require('node:child_process');
    const {writeFileSync}=require('node:fs');
    process.on('SIGTERM',()=>{});
    writeFileSync(${JSON.stringify(pidFile('middle'))},String(process.pid));
    spawn(process.execPath,['-e',${JSON.stringify(grandchild)}],{stdio:'ignore'});
    setInterval(()=>{},1000);
  `
  const leader = `
    const {spawn}=require('node:child_process');
    const {writeFileSync}=require('node:fs');
    process.on('SIGTERM',()=>{${leaderExits ? 'process.exit(0)' : ''}});
    writeFileSync(${JSON.stringify(pidFile('leader'))},String(process.pid));
    spawn(process.execPath,['-e',${JSON.stringify(middle)}],{stdio:'ignore'});
    setInterval(()=>{},1000);
  `
  t.after(() => {
    if (existsSync(pidFile('leader'))) {
      try { process.kill(-Number(readFileSync(pidFile('leader'), 'utf8')), 'SIGKILL') } catch {}
    }
    rmSync(root, { recursive: true, force: true })
  })
  return { root, marker, leader, ready: () => existsSync(pidFile('grandchild')),
    pids: () => ['leader', 'middle', 'grandchild'].map(role => Number(readFileSync(pidFile(role), 'utf8'))) }
}

test('超时清理整个私有命令组，忽略TERM的孙进程不能继续写入且不影响无关进程', async t => {
  const fixture = processTree(t, false)
  const unrelated = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore', detached: true })
  t.after(() => { try { process.kill(-unrelated.pid, 'SIGKILL') } catch {} })
  const result = await runHarnessCommand(process.execPath, ['-e', fixture.leader], {
    cwd: fixture.root, env: { ...process.env }, timeoutMs: 1000, onData() {},
  })
  assert.equal(result.timedOut, true)
  assert.equal(result.aborted, false)
  assert.equal(result.signal, 'SIGKILL')
  await waitFor(() => fixture.pids().every(pid => !active(pid)))
  assert.equal(existsSync(fixture.marker), false)
  assert.equal(active(unrelated.pid), true)
})

test('取消时CLI先退出也等待命令组强杀完成，返回后才可清理资源', async t => {
  const fixture = processTree(t, true), controller = new AbortController(), graceMs = 180
  const pending = runHarnessCommand(process.execPath, ['-e', fixture.leader], {
    cwd: fixture.root, env: { ...process.env }, timeoutMs: 10_000, graceMs, signal: controller.signal, onData() {},
  })
  await waitFor(fixture.ready)
  const started = Date.now()
  controller.abort()
  const result = await pending
  assert.equal(result.aborted, true)
  assert.equal(result.timedOut, false)
  assert.equal(result.code, 0, '直接CLI已经正常响应TERM退出')
  assert.ok(Date.now() - started >= graceMs - 5, '不能在CLI退出时取消孙进程强杀定时器')
  await waitFor(() => fixture.pids().every(pid => !active(pid)))
  assert.equal(existsSync(fixture.marker), false)
})

test('命令启动失败保留原始错误且不启动资源清理计时器', async () => {
  const result = await runHarnessCommand('/nonexistent/hep-test-command', [], {
    cwd: tmpdir(), env: { ...process.env }, timeoutMs: 1000, onData() {},
  })
  assert.equal(result.error.code, 'ENOENT')
  assert.equal(result.timedOut, false)
  assert.equal(result.aborted, false)
})
