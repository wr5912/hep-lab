import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { beginOperation, reconcileOperations, requireOperationScratch, resumeOperation } from '../tools/operation-registry.mts'
import { temporaryDirectory } from '../harness-engineering-platform/tests/support/testkit.mts'
import { dockerMountFixture } from './operation-registry-fixture.mjs'

function fixture(t) {
  const root = temporaryDirectory(t, 'zz-test-hep-operations-')
  const mounts = dockerMountFixture(t, root)
  return { root, mounts }
}

test('未登记的运维目录和符号链接可见且不会被回收', t => {
  const { root } = fixture(t)
  const legacy = join(root, '.hep/operations/legacy-acceptance')
  mkdirSync(legacy, { recursive: true })
  const archive = join(legacy, 'retained.zip')
  writeFileSync(archive, 'fixture')
  const alias = join(root, '.hep/operations/operational-alias')
  symlinkSync(legacy, alias)
  const result = reconcileOperations(root, { apply: true })
  assert.deepEqual(result.deleted, [])
  assert.deepEqual(result.unregistered.map(record => record.path).sort(), [legacy, alias])
  assert.equal(readFileSync(archive, 'utf8'), 'fixture')
})

test('已失败的打包批次可续接，活跃租约和错误批次类型拒绝接管', t => {
  const { root } = fixture(t)
  const first = beginOperation(root, { kind: 'release-package' })
  first.saveProgress({ version: 1, completed: ['platform'] })
  assert.throws(() => resumeOperation(root, first.id, 'release-package'), /仍由原进程持有/u)
  first.close('failed')
  assert.throws(() => resumeOperation(root, first.id, 'offline-install'), /批次类型/u)
  const resumed = resumeOperation(root, first.id, 'release-package')
  assert.deepEqual(resumed.progress(), { version: 1, completed: ['platform'] })
  resumed.close('succeeded')
})

test('验收控制进程退出后仍保护登记的子进程，退出后同批可续跑', async t => {
  const { root } = fixture(t)
  const entry = new URL('../tools/operation-registry.mts', import.meta.url).href
  const controller = spawn(process.execPath, ['--input-type=module', '-e', `
    import { spawn } from 'node:child_process'
    import { once } from 'node:events'
    import { beginOperation } from ${JSON.stringify(entry)}
    const batch = beginOperation(process.argv[1], { kind: 'release-package', exclusive: true })
    const child = spawn('/bin/sleep', ['30'], { detached: true, stdio: 'ignore' })
    await once(child, 'spawn')
    batch.registerChild(child.pid, 'package-command')
    const scratch = batch.createScratch('image-load')
    process.send({ id: batch.id, child: child.pid, scratch })
  `, root], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] })
  t.after(() => { if (!controller.signalCode && controller.exitCode === null) controller.kill() })
  const message = once(controller, 'message')
  const [proof] = await message
  assert.throws(() => beginOperation(root, { kind: 'release-package', exclusive: true }), /正在占用资源/u)
  let live = true
  t.after(() => { if (live) { try { process.kill(proof.child, 'SIGTERM') } catch {} } })
  const closed = once(controller, 'exit')
  controller.kill('SIGKILL')
  await closed
  assert.throws(() => resumeOperation(root, proof.id, 'release-package'), /仍由原进程持有/)
  assert.throws(() => beginOperation(root, { kind: 'release-package', exclusive: true }), /子进程仍在运行/u)
  const cleanup = reconcileOperations(root, { apply: true })
  assert.ok(cleanup.retained.some(item => item.path === proof.scratch && item.reason.includes('子进程仍在运行')))
  process.kill(proof.child, 'SIGTERM')
  const deadline = performance.now() + 3_000
  while (performance.now() < deadline) {
    try {
      const resumed = resumeOperation(root, proof.id, 'release-package', true)
      live = false
      assert.equal(resumed.close('cancelled').deleted.length, 1)
      return
    } catch (error) {
      assert.match(error.message, /仍由原进程持有/)
      await delay(25)
    }
  }
  assert.fail('已终止的批次子进程未释放续跑条件')
})

test('完成或失败后只回收登记暂存并保留原始证据', t => {
  const { root } = fixture(t)
  const raw = join(root, 'report.json')
  writeFileSync(raw, 'evidence')
  const batch = beginOperation(root, { kind: 'offline-install', report: raw })
  const scratch = batch.createScratch('expand')
  writeFileSync(join(scratch, 'generated'), 'ephemeral')
  assert.match(scratch, /\/\.tmp\/work\/operation-[0-9a-f-]+-expand$/)
  assert.equal(requireOperationScratch(root, batch.id, 'expand'), scratch)
  assert.equal(statSync(batch.directory).mode & 0o777, 0o700)
  assert.equal(statSync(join(batch.directory, 'operation.json')).mode & 0o777, 0o600)
  assert.equal(reconcileOperations(root).candidates.length, 0)
  assert.deepEqual(batch.close('failed').deleted.map(row => row.path), [scratch])
  assert.equal(readFileSync(raw, 'utf8'), 'evidence')
  assert.equal(existsSync(scratch), false)
  assert.throws(() => requireOperationScratch(root, batch.id, 'expand'), /已回收/)
  assert.equal(existsSync(join(batch.directory, 'operation.json')), true)
  assert.equal(reconcileOperations(root, { apply: true }).deleted.length, 0)
})

test('交接期与并行批次受保护，过期后仅回收同一已登记暂存', t => {
  const { root } = fixture(t)
  const first = beginOperation(root, { kind: 'offline-install' })
  const second = beginOperation(root, { kind: 'offline-install' })
  const a = first.createScratch('expand')
  const b = second.createScratch('expand')
  const until = Date.now() + 30_000
  assert.equal(first.close('held', { reason: '复验交接', retainUntil: until }).deleted.length, 0)
  assert.equal(reconcileOperations(root, { apply: true, now: until - 1 }).deleted.length, 0)
  assert.deepEqual(reconcileOperations(root, { now: until + 1 }).candidates.map(row => row.path), [a])
  assert.deepEqual(reconcileOperations(root, { apply: true, now: until + 1 }).deleted.map(row => row.path), [a])
  assert.equal(existsSync(b), true)
  assert.deepEqual(second.close('cancelled').deleted.map(row => row.path), [b])
})

test('明确暂存根后保护 Docker 停止容器经符号链接挂载的父目录', t => {
  const { root, mounts } = fixture(t)
  const base = join(root, '.tmp/work')
  const batch = beginOperation(root, { kind: 'offline-install' })
  assert.throws(() => batch.createScratch('expand', join(base, 'unregistered')), /暂存根须为控制仓/)
  const scratch = batch.createScratch('expand', base)
  assert.equal(scratch, join(base, 'operation-' + batch.id.slice('hep-operation-'.length) + '-expand'))
  const bindAlias = join(root, 'bind-alias')
  symlinkSync(base, bindAlias)
  writeFileSync(mounts, JSON.stringify([{ Type: 'bind', Source: bindAlias }]))
  assert.equal(batch.close('succeeded').deleted.length, 0)
  assert.equal(existsSync(scratch), true)
  rmSync(mounts)
  assert.equal(reconcileOperations(root, { apply: true }).deleted.length, 1)
  assert.equal(existsSync(base), true)
})

test('保护替换目录、符号链接、Git 工作树、证据引用和未知批次', t => {
  const { root } = fixture(t)
  const batch = beginOperation(root, { kind: 'offline-install' })
  const replaced = batch.createScratch('replaced')
  renameSync(replaced, replaced + '-original')
  mkdirSync(replaced, { mode: 0o700 })
  assert.throws(() => requireOperationScratch(root, batch.id, 'replaced'), /身份已变化/)
  const repo = batch.createScratch('repository')
  writeFileSync(join(repo, '.git'), 'gitdir: somewhere')
  const evidence = batch.createScratch('with-evidence')
  const report = join(evidence, 'raw.json')
  writeFileSync(report, 'original')
  batch.recordRetained(report, '已登记原始证据')
  const aliased = batch.createScratch('aliased')
  renameSync(aliased, aliased + '-original')
  symlinkSync(replaced, aliased)
  const unknown = join(root, '.hep/operations/legacy-batch')
  mkdirSync(unknown)
  assert.equal(batch.close('failed').deleted.length, 0)
  for (const path of [replaced, repo, report, aliased, unknown]) assert.equal(existsSync(path), true)
})

test('回收执行核对其他批次在预览后新登记的引用', t => {
  const { root, mounts } = fixture(t)
  const owner = beginOperation(root, { kind: 'offline-install' })
  const scratch = owner.createScratch('expand')
  writeFileSync(mounts, JSON.stringify([{ Type: 'bind', Source: scratch }]))
  assert.equal(owner.close('failed').deleted.length, 0)
  rmSync(mounts)
  assert.deepEqual(reconcileOperations(root).candidates.map(row => row.path), [scratch])
  const consumer = beginOperation(root, { kind: 'offline-install' })
  consumer.recordRetained(join(scratch, 'source.txt'), '另一批次已引用')
  assert.equal(reconcileOperations(root, { apply: true }).deleted.length, 0)
  assert.equal(existsSync(scratch), true)
  consumer.close('succeeded')
})

test('已结束批次保留子进程仍打开的暂存目录', { timeout: 10_000 }, async t => {
  const { root } = fixture(t)
  const batch = beginOperation(root, { kind: 'offline-install' })
  const scratch = batch.createScratch('expand')
  const child = spawn(process.execPath, ['-e', 'console.log("started");setInterval(() => {}, 10000)'],
    { cwd: scratch, stdio: ['ignore', 'pipe', 'inherit'] })
  t.after(() => child.kill('SIGKILL'))
  await once(child.stdout, 'data')
  assert.equal(batch.close('failed').deleted.length, 0)
  assert.equal(existsSync(scratch), true)
  const done = once(child, 'exit')
  child.kill('SIGTERM')
  await done
  assert.deepEqual(reconcileOperations(root, { apply: true }).deleted.map(row => row.path), [scratch])
})

test('宿主进程退出前保留暂存，SIGKILL 后由新进程回收', { timeout: 10_000 }, async t => {
  const { root } = fixture(t)
  const registry = new URL('../tools/operation-registry.mts', import.meta.url).href
  const script = `import { beginOperation } from ${JSON.stringify(registry)}
    const batch = beginOperation(process.argv[1], {kind:'offline-install'})
    console.log(batch.createScratch('expand'))
    setInterval(() => {}, 10000)`
  const child = spawn(process.execPath, ['--input-type=module', '--eval', script, root], { stdio: ['ignore', 'pipe', 'inherit'] })
  t.after(() => child.kill('SIGKILL'))
  const data = await once(child.stdout, 'data')
  const scratch = String(data[0]).trim()
  assert.equal(reconcileOperations(root, { apply: true }).deleted.length, 0)
  const done = once(child, 'exit')
  child.kill('SIGKILL')
  await done
  assert.deepEqual(reconcileOperations(root, { apply: true }).deleted.map(row => row.path), [scratch])
  assert.equal(existsSync(scratch), false)
})
