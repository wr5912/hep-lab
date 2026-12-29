import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { confirmStandaloneTurn, runStandaloneRollback, standaloneJourneyOperation, standaloneMockMcp, verifyInitialStandaloneObservation,
  verifyStandalonePredecessor } from './delivery-journey-standalone.mts'
import { buildStandaloneMedia } from './delivery-journey-artifact.mts'
import { switchHostedDeliveryVersions } from './delivery-journey-hosted.mts'
import { runParentDeliveryRecovery } from './delivery-journey-recovery.mts'
import { installedRepositoryLayout } from './journey-layout.mts'
import { journeyModel as model } from './configuration-settings.mts'
import { directAssetTool, groupedAssetTool } from './journey-contract.mts'
import { testScratch } from '../tools/storage.mts'

const endpoint = 'http://172.17.0.1:18087/mcp/'
const request = 'test-request'

test('10 自动导出向正式入口传递固定变体、离线种子和原始镜像摘要', async t => {
  const root = testScratch()
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const launcher = join(root, 'packages/tooling/hep-deploy/platform-support/dsh-deploy')
  const out = join(root, 'media'), seedFile = join(root, 'seed.json')
  mkdirSync(dirname(launcher), { recursive: true })
  mkdirSync(out)
  writeFileSync(seedFile, '{}\n')
  writeFileSync(launcher, '#!' + process.execPath + '\n' + `
const { writeFileSync } = require('node:fs')
const { join } = require('node:path')
const args = process.argv.slice(2), option = key => args[args.indexOf(key) + 1]
const out = option('--out'), archive = join(out, 'agent.zip')
writeFileSync(join(out, 'arguments.json'), JSON.stringify(args))
writeFileSync(archive, 'fixture')
console.log(JSON.stringify({ archive, size: 7, sha256: '3'.repeat(64), agentId: option('--agent-id'),
  experimentId: option('--source'), arch: option('--arch'), mode: option('--mode') }))
`, { mode: 0o700 })
  const source = `business:security-operations-expert/variants/VAR-test@${'4'.repeat(40)}`
  const image = { id: 'sha256:' + '1'.repeat(64), fingerprint: 'sha256:' + '2'.repeat(64), archiveSha256: 'a'.repeat(64) }
  const result = await buildStandaloneMedia({ programRoot: root, assetRoot: join(root, 'data'), agentId: 'security-operations-expert',
    experimentId: source, arch: 'amd64', mode: 'offline', out, seedFile, expectedCandidateSha256: 'b'.repeat(64), image })
  assert.equal(result.archive, join(out, 'agent.zip'))
  const args = JSON.parse(readFileSync(join(out, 'arguments.json'), 'utf8'))
  assert.equal(args[0], 'agent-pack')
  const option = key => args[args.indexOf(key) + 1]
  for (const [key, expected] of [['--source', source], ['--mode', 'offline'], ['--seed-file', seedFile],
    ['--expected-image-id', image.id], ['--expected-archive-sha256', image.archiveSha256], ['--expected-candidate-sha256', 'b'.repeat(64)]]) {
    assert.equal(option(key), expected)
  }
})

test('独立启动之前只连接本机固定 Mock，保留并禁用声明中的其它来源', () => {
  const direct = { id: 'ai-soc-master', url: endpoint, enabled: true, headers: [], tools: { mode: 'selected', names: ['get_soc_asset_by_asset_id'] } }
  assert.deepEqual(standaloneMockMcp(['soc-readonly', 'ai-soc-master', 'other', 'other'], endpoint), {
    servers: [
      direct,
      { id: 'other', enabled: false, tools: { mode: 'selected', names: [] } },
    ],
    groups: [{ id: 'soc-readonly', members: [
      { serverId: 'ai-soc-master', names: ['get_soc_asset_by_asset_id'], resourceUris: [], resourceTemplates: [] },
    ] }],
    mountServerIds: ['soc-readonly'], sharedToken: '',
  })
  assert.deepEqual(standaloneMockMcp(['soc-readonly', 'ai-soc-master'], endpoint, true), {
    servers: [direct,
      { id: 'soc-readonly', enabled: false, tools: { mode: 'selected', names: [] } },
    ],
    groups: [], mountServerIds: ['ai-soc-master'], sharedToken: '',
  })
  assert.throws(() => standaloneMockMcp([], 'https://172.17.0.1:18087/mcp/'), /本机 MCP 地址格式/)
  assert.throws(() => standaloneMockMcp(['invalid/path'], endpoint), /连接 ID 无效/)
})

function events() {
  const receipt = { code: 200, data: { assetId: 9106, hostname: 'mock-app' }, simulated: true, sideEffect: false }
  return [
    { type: 'user/message', data: { source: { rpcId: request } } },
    { type: 'request/header', data: { header: { config: { ...model }, tools: [{ name: 'builtin' }, { name: groupedAssetTool }] } } },
    { type: 'tool/call', data: { name: groupedAssetTool, callId: 'call-1', arguments: '{"assetId":9106}' } },
    { type: 'tool/result', data: { message: { toolCallId: 'call-1', content: [{ type: 'text', text: JSON.stringify(receipt) }] } } },
    { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '模拟资产 9106 的主机名为 mock-app。' }] } } },
    { type: 'turn/end', data: { reason: { kind: 'completed' } } },
  ].map((event, seq) => ({ ...event, seq: seq + 1 }))
}

test('独立原生请求须核对真实路由、工具参数、回执与答复', () => {
  const proof = confirmStandaloneTurn(events(), request)
  assert.equal(proof.completed, true)
  assert.deepEqual(proof.model, model)
  assert.deepEqual(proof.result, { assetId: 9106, hostname: 'mock-app', simulated: true, sideEffect: false })
  assert.equal(proof.tool.resultSequence, 4)
  assert.equal(confirmStandaloneTurn(events().slice(0, -1), request), undefined)
  assert.equal(confirmStandaloneTurn(events(), 'another-request'), undefined)
})

test('独立验收拒绝额外工具、其它模型、空回执与错误资产参数', () => {
  const otherTool = events()
  otherTool[1].data.header.tools.push({ name: 'mcp__another__tool' })
  assert.throws(() => confirmStandaloneTurn(otherTool, request), /可用 MCP 工具/)
  const route = events()
  route[1].data.header.config.reasoningEffort = 'high'
  assert.throws(() => confirmStandaloneTurn(route, request), /实际模型/)
  const missing = events()
  missing[3].data.message.content = []
  assert.throws(() => confirmStandaloneTurn(missing, request), /缺少本机 Mock/)
  const incorrect = events()
  incorrect[2].data.arguments = { assetId: 1 }
  assert.throws(() => confirmStandaloneTurn(incorrect, request), /实际参数/)
})

test('回退资格绑定旧版本实际业务回执，引用或原始文件变化即失败', t => {
  const scratch = mkdtempSync(join(tmpdir(), 'hep-standalone-qualification-'))
  t.after(() => rmSync(scratch, { recursive: true, force: true }))
  const path = join(scratch, 'hosted-business.json')
  const source = `business:security-operations-expert@${'a'.repeat(40)}`
  const workspaceId = 'test-workspace'
  const sourceSha256 = 'b'.repeat(64)
  const containerId = 'c'.repeat(64)
  const loadedDigest = `sha256:${'d'.repeat(64)}`
  const image = `sha256:${'e'.repeat(64)}`
  const current = {
    qualifyPredecessor: true, workspaceId, source, sourceDigest: `sha256:${sourceSha256}`, loadedDigest, containerId, image,
    business: { sourceId: source, imageId: image, harnessContainerId: containerId, harnessDigest: loadedDigest,
      sessionId: 'session-test', requestId: request, turnEnd: 'completed', replyVerified: true, modelError: false,
      modelRoutes: [model], calls: [{ name: directAssetTool, callId: 'call-1' }],
      tool: { name: directAssetTool, callId: 'call-1', arguments: { assetId: 9106 }, assetId: 9106, hostname: 'mock-app', simulated: true, sideEffect: false } },
  }
  const write = () => {
    const serialized = JSON.stringify(current)
    writeFileSync(path, serialized, { mode: 0o600 })
    return { path, sha256: createHash('sha256').update(serialized).digest('hex'), workspaceId, sourceSha256 }
  }
  const qualification = write()
  assert.equal(verifyStandalonePredecessor(source, qualification).state, 'pass')
  assert.throws(() => verifyStandalonePredecessor(source, { ...qualification, workspaceId: 'other-workspace' }), /实际业务复核/)
  current.business.tool.sideEffect = true
  const unsafe = write()
  assert.throws(() => verifyStandalonePredecessor(source, qualification), /回执已发生变化/)
  assert.throws(() => verifyStandalonePredecessor(source, unsafe), /实际业务复核/)
})

test('相同介质或跨工作区的旧版本在使用任何产品入口之前被拒绝', async () => {
  const source = { program: '/program', data: '/data', arch: 'amd64', sourceId: `business:security-operations-expert@${'a'.repeat(40)}` }
  const medium = { archiveSha256: 'b'.repeat(64), image: { id: 'same', fingerprint: 'same' } }
  const current = { source, medium }
  const previous = { source: { ...source, sourceId: `business:security-operations-expert@${'c'.repeat(40)}` }, medium }
  await assert.rejects(runStandaloneRollback(current, previous, assert.fail, assert.fail), /两个不同版本/)
  await assert.rejects(runStandaloneRollback(current, { source: { ...previous.source, data: '/other' },
    medium: { ...medium, archiveSha256: 'd'.repeat(64) } }, assert.fail, assert.fail), /同批固定程序/)
})

test('低算力托管回退在交接指定工作区的业务仓核对父版 Git 谱系', async t => {
  const root = testScratch()
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const { business, data } = installedRepositoryLayout(root)
  const program = join(root, 'harness-engineering-platform')
  mkdirSync(business, { recursive: true })
  const git = (...args) => execFileSync('git', args, { cwd: business, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  git('init', '-q')
  const commit = name => {
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@localhost', 'commit', '--allow-empty', '-qm', name)
    return git('rev-parse', 'HEAD')
  }
  const base = commit('共同前驱')
  const variant = commit('固定变体')
  git('switch', '--detach', base)
  const unrelated = commit('同仓但非父版')
  const version = { sourceRef: `git:${variant}`, sourceId: `business:security-operations-expert/variants/VAR-delivery@${variant}` }
  const rollbackVersion = { sourceId: `business:security-operations-expert@${unrelated}` }
  const privateWorkspace = { source: { instance: { data, program } } }
  const handoff = { workspaceId: 'isolated-delivery', selection: { version, rollbackVersion },
    source: { source: { source: { source: { source: privateWorkspace } } } } }
  const initial = { workspaceId: handoff.workspaceId, source: version.sourceId, business: { replyVerified: true } }
  await assert.rejects(switchHostedDeliveryVersions(handoff, initial, unrelated, assert.fail, assert.fail),
    /托管回退版本关系不符/)
})

test('低算力回退拒绝普通交接及与 08 不同的程序提交，不创建回退记录', async t => {
  const scratch = testScratch()
  t.after(() => rmSync(scratch, { recursive: true, force: true }))
  const output = join(scratch, 'delivery')
  const handoff = { journey: '08', selection: { computeRoute: 'code-only' } }
  await assert.rejects(runParentDeliveryRecovery({ handoff }, output, assert.fail), /需要 09 通过报告/)
  const parent = { programCommit: 'a'.repeat(40) }
  const differentProgram = { journey: '09', source: { parent: { version: parent } },
    selection: { computeRoute: 'code-only', rollbackVersion: parent, version: { programCommit: 'b'.repeat(40) } } }
  await assert.rejects(runParentDeliveryRecovery({ handoff: differentProgram }, output, assert.fail), /同批固定程序/)
  assert.equal(existsSync(output), false)
})

test('从首次正式离线验收复用原入口，必须同时核对原生业务和清理回执', t => {
  const scratch = mkdtempSync(join(tmpdir(), 'hep-standalone-observation-'))
  t.after(() => rmSync(scratch, { recursive: true, force: true }))
  const hash = value => createHash('sha256').update(value).digest('hex')
  const write = (name, data) => {
    const path = join(scratch, name)
    const bytes = JSON.stringify(data)
    writeFileSync(path, bytes, { mode: 0o600 })
    return { path, sha256: hash(bytes) }
  }
  const source = { sourceId: `business:security-operations-expert@${'a'.repeat(40)}` }
  const medium = { archiveSha256: 'b'.repeat(64), harnessSha256: 'c'.repeat(64),
    image: { id: `sha256:${'d'.repeat(64)}`, fingerprint: `sha256:${'e'.repeat(64)}` } }
  const exportSha256 = 'f'.repeat(64)
  const target = '/var/tmp/hep-journey-10-BAS123/home/standalone/security-operations-expert'
  const project = `hep-agent-security-operations-expert-${hash(target).slice(0, 12)}`
  const business = confirmStandaloneTurn(events(), request)
  const businessSha256 = hash(JSON.stringify(business.result))
  const delivery = { installation: { target, project, mode: 'offline', archiveSha256: medium.archiveSha256 },
    runtime: { entry: 'http://127.0.0.1:43503/assistant/', id: 'a'.repeat(64), image: medium.image.id,
      fingerprint: medium.image.fingerprint, sourceId: source.sourceId, harnessSha256: medium.harnessSha256, exportSha256 },
    business: { ...business, sessionId: 'session-test', expectationSha256: businessSha256, resultSha256: businessSha256 } }
  const observations = { delivery: write('standalone-observed.json', delivery),
    cleanup: write('standalone-cleanup.json', { target, project, cleaned: true }) }
  const edition = { source, medium, exportSha256 }
  assert.equal(verifyInitialStandaloneObservation(edition, observations).port, 43503)
  const operationId = '00000000-0000-4000-8000-000000000001'
  const managed = fileURLToPath(new URL('../.tmp/work/operation-' + operationId + '-installation', import.meta.url))
  const managedTarget = join(managed, 'home/standalone/security-operations-expert')
  assert.deepEqual(standaloneJourneyOperation(managedTarget), { scratch: managed, operationId: 'hep-operation-' + operationId })
  assert.equal(standaloneJourneyOperation(target), undefined)
  const current = { installation: { ...delivery.installation, target: managedTarget,
    project: `hep-agent-security-operations-expert-${hash(managedTarget).slice(0, 12)}` }, runtime: delivery.runtime, business: delivery.business }
  assert.equal(verifyInitialStandaloneObservation(edition, {
    delivery: write('managed-observation.json', current),
    cleanup: write('managed-cleanup.json', { target: managedTarget, project: current.installation.project, cleaned: true }),
  }).port, 43503)
  assert.throws(() => verifyInitialStandaloneObservation({ ...edition, exportSha256: '0'.repeat(64) }, observations), /交付版本不一致/)
  const wrong = { ...observations, cleanup: write('cleanup-wrong.json', { target, project, cleaned: false }) }
  assert.throws(() => verifyInitialStandaloneObservation(edition, wrong), /退出状态/)
  delivery.runtime.entry = 'http://127.0.0.1:18120/assistant/'
  const publicPort = { ...observations, delivery: write('standalone-observed.json', delivery) }
  assert.throws(() => verifyInitialStandaloneObservation(edition, observations), /回执已发生变化/)
  assert.throws(() => verifyInitialStandaloneObservation(edition, publicPort), /专用本机端口/)
})
