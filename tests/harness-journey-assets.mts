import { journeyAgentId } from './journey-contract.mts'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { posix } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { assetContractPath, currentHarnessContractPath, nativeHarnessContractPath } from '../harness-engineering-platform/packages/host/hep-assets/contracts/business-asset-contract.ts'
import { nativeHarnessBundle, nativeHarnessHome } from '../harness-engineering-platform/packages/host/hep-assets/contracts/harness-runtime-config.ts'

type Platform = (method: string, payload?: any) => Promise<any>
type Asset = { path: string, kind: string, content?: string, sha256: string | null, editable: boolean }
type Edit = { path: string, content: string | null, expected_sha256: string | null }
type AuthoredFile = { path: string, before: Asset, content: string, sha256: string }
type GeneratedFile = { path: string, before: Asset, sha256: string }
type BuildReceipt = Record<string, any> & { esm_sha256: string, build_digest: string, output_path: string }
type BuildWrite = { receipt: BuildReceipt, outputBefore: Asset, manifestBefore: Asset, harnessBefore: Record<string, any> }

const hash = (value: string) => createHash('sha256').update(value).digest('hex')
const digest = /^[a-f0-9]{64}$/
const mockAgentId = journeyAgentId
const harnessPath = 'harness.yaml'
const readOnlyMockTool = 'mcp__ai-soc-master__get_soc_asset_by_asset_id'

type HarnessLayoutInput = { schema_version?: string, loadable_assets?: { home?: string, profile?: string, profile_patch?: string } }

export function webHarnessLayout(harness: HarnessLayoutInput) {
  const assets = harness.loadable_assets
  assert.ok(assets?.profile === 'web', '旅程需要业务 Harness 的原生 Web Profile')
  const home = nativeHarnessHome(harness.schema_version)
  if (home) {
    assert.equal(assets.home, home, '原生 HOME 须匹配当前 Harness 合同')
    const bundle = nativeHarnessBundle(assets.profile, home)
    return { instructions: `${home}/AGENTS.md`, skills: `${home}/skills`, references: `${home}/references`,
      plugins: `${bundle}/plugins`, bundlePatch: `${bundle}/cordis.patch.yml`,
      contract: home === 'dsh-home' ? currentHarnessContractPath : nativeHarnessContractPath,
      mounts: [{ source: `${home}/`, target: '/var/lib/dsh/' }] }
  }
  const bundlePatch = assets?.profile_patch
  assert.ok(bundlePatch && /^dsh\/managed\/[\w.-]+\.yml$/u.test(bundlePatch), '旧版 Profile 装载入口不在候选 Managed 目录')
  return { instructions: 'dsh/workspace/AGENTS.md', skills: 'dsh/workspace/.agents/skills', references: 'dsh/workspace/docs',
    plugins: 'dsh/managed', bundlePatch, contract: assetContractPath,
    mounts: [{ source: 'dsh/managed/', target: '/opt/dsh-managed/' },
      { source: 'dsh/workspace/.agents/skills/', target: '/work/harness/workspace/.agents/skills/' },
      { source: 'dsh/workspace/AGENTS.md', target: '/work/harness/workspace/AGENTS.md' }] }
}

function editableText(asset: Asset) {
  assert.ok(asset.kind === 'text' && asset.editable && typeof asset.content === 'string'
    && asset.sha256 === hash(asset.content), `资产无法以可编辑原文回读：${asset.path}`)
  return asset.content
}

function workflowSource(id: string, knowledgeImport: string, probePath: string) {
  return `import { Annotation, END, START, StateGraph } from '@harness-platform/workflow-runtime'
import reference from ${JSON.stringify(knowledgeImport)}

export const name = '${id}'
export const inject = ['connection', 'agents', 'tools']

const State = Annotation.Root({ label: Annotation<string>(), marker: Annotation<string>() })
const graph = new StateGraph(State)
  .addNode('read-reference', () => ({ label: reference.label }))
  .addNode('form-reply', ({ label }) => ({ marker: label === reference.label ? reference.marker : '' }))
  .addEdge(START, 'read-reference')
  .addEdge('read-reference', 'form-reply')
  .addEdge('form-reply', END)
  .compile()

type Route = { path: string, methods: string[], requestBody: 'buffered', fetch: (request: Request) => Promise<Response> }

export function apply(ctx: {
  connection: { fetch: { register: (route: Route) => unknown } },
  agents: { get: (id: string) => object | undefined },
  tools: { get: (name: string, agent: object) => unknown },
}) {
  ctx.connection.fetch.register({
    path: '/${probePath}',
    methods: ['GET'],
    requestBody: 'buffered',
    fetch: async request => {
      const id = new URL(request.url).searchParams.get('sessionId')
      if (id === null) return Response.json(await graph.invoke({}))
      if (!/^session-[a-f0-9-]{36}$/i.test(id)) return Response.json({ ready: false }, { status: 400 })
      const agent = ctx.agents.get(id)
      return Response.json({ ready: agent !== undefined && ctx.tools.get('${readOnlyMockTool}', agent) !== undefined },
        { headers: { 'Cache-Control': 'no-store' } })
    },
  })
}
`
}

/** 仅在 03 交接核验后的私有平台上调用；原始文件正文只保留在本次驱动内存中。 */
export async function prepareHarnessAuthoring({ platform, agentId, runId }: {
  platform: Platform, agentId: string, runId: string
}) {
  assert.equal(agentId, mockAgentId, '04 开发写入仅允许 03 交接的 Mock Harness')
  assert.match(runId, /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i)
  const token = runId.replaceAll('-', '').slice(0, 12).toLowerCase()
  const fixtureId = `zz-test-j04-${token}`
  const source = `business:${agentId}`
  const detail = await platform('agents/business/detail', { source })
  assert.ok(detail.id === agentId && detail.source_id === source && detail.tag === null, '目标不是当前 Mock 业务工作树')
  const layout = webHarnessLayout(detail.harness)
  const { instructions: workspaceInstructions, bundlePatch: patchPath, mounts } = layout
  const entryPath = `${layout.plugins}/${fixtureId}.ts`
  const emittedPath = entryPath.replace(/\.ts$/, '.mjs')
  const probePath = `api/hep-uat/j04-${token}`
  const marker = `HEP-J04-${token.toUpperCase()}`
  const label = '静态样例资产'
  const knowledgePath = `${layout.references}/${fixtureId}.json`
  const knowledgeImport = posix.relative(posix.dirname(entryPath), knowledgePath)
  const skillPath = `${layout.skills}/${fixtureId}/SKILL.md`
  const trigger = `工作流样例查询 ${token}`
  const prompt = `${trigger}。请按当前 Harness 的样例规范查询模拟资产并回复。只读，不调用外部服务，不更改任何状态。`
  const read = async (path: string): Promise<Asset> => {
    const result = await platform('agents/edit/read', { experiment_id: source, path })
    assert.equal(result.path, `agents/${agentId}/${path}`, '读取回执的资产身份不符')
    assert.ok(result.kind === 'missing' ? result.sha256 === null : digest.test(result.sha256), '资产读取回执缺少有效摘要')
    return result
  }
  const [instructions, patch, manifest, knowledge, skill, entry, output] = await Promise.all([
    workspaceInstructions, patchPath, harnessPath, knowledgePath, skillPath, entryPath, emittedPath,
  ].map(read))
  editableText(manifest)
  for (const asset of [knowledge, skill, entry, output]) assert.equal(asset.kind, 'missing', `04 临时资产已存在：${asset.path}`)
  const patchText = editableText(patch)
  const insert = '\n- insert:\n'
  assert.equal(patchText.split(insert).length, 2, '不能唯一定位 Mock Profile 的装载段')
  const pluginMount = mounts.find(({ source }) => emittedPath.startsWith(source))
  assert.ok(pluginMount, '样例插件必须位于 Profile 的加载目录')
  const modulePath = pluginMount.target + emittedPath.slice(pluginMount.source.length)
  const profile = patchText.replace(insert, `${insert}    - id: ${fixtureId}\n      name: ${modulePath}\n\n`)
  const skillBody = [
    '---', `name: ${fixtureId}`, 'description: 核对旅程 04 的固定模拟资产和样例回执。', '---', '',
    '# 固定模拟资产查询', '',
    '仅用平台已连接的本机模拟资产查询工具，查询固定资产编号 9106。不要使用外部服务或写操作。',
    `取得工具实际返回的主机名，再回复资产编号、主机名和固定回执标记 ${marker}。如工具不可用，请说明失败，不猜测主机名。`, '',
  ].join('\n')
  const planned: [string, Asset, string][] = [
    [workspaceInstructions, instructions, `${editableText(instructions).trimEnd()}\n\n## 本次私有样例验证\n\n用户输入以「${trigger}」开头时，先读取 \`${fixtureId}\` Skill，再按其样例要求执行固定的本机只读查询。其他请求沿用原有行为。\n`],
    [skillPath, skill, skillBody],
    [knowledgePath, knowledge, JSON.stringify({ label, marker }, null, 2) + '\n'],
    [entryPath, entry, workflowSource(fixtureId, knowledgeImport, probePath)],
    [patchPath, patch, profile],
  ]
  const files: AuthoredFile[] = planned.map(([path, before, content]) => ({ path, before, content, sha256: hash(content) }))
  return { platform, read, source, agentId, fixtureId, entryPath, emittedPath, skillPath, knowledgePath, probePath, mounts,
    marker, label, toolName: readOnlyMockTool, prompt, manifest, output, originalHarness: detail.harness, files,
    owned: new Map<string, { before: Asset, sha256: string }>(), rebuiltOutputs: [] as GeneratedFile[],
    pendingBuild: {} as { receipt?: BuildReceipt, write?: BuildWrite } }
}

export type HarnessAuthoring = Awaited<ReturnType<typeof prepareHarnessAuthoring>>

function checkEditReceipt(receipt: any, edits: Edit[], dryRun: boolean) {
  assert.equal(receipt.dry_run, dryRun, '编辑回执的预览标记不符')
  assert.equal(receipt.edits?.length, edits.length)
  for (const [index, edit] of edits.entries()) {
    const row = receipt.edits[index]
    assert.equal(row.path, edit.path, '编辑回执路径不符')
    assert.equal(row.before_sha256, edit.expected_sha256, '编辑回执的原摘要不符')
    assert.equal(row.after_sha256, edit.content === null ? null : hash(edit.content), '编辑回执的新摘要不符')
    assert.equal(row.changed, true)
  }
}

async function applyEdits(fixture: HarnessAuthoring, edits: Edit[], method: 'apply' | 'preview') {
  const receipt = await fixture.platform(`agents/edit/${method}`, { experiment_id: fixture.source, edits })
  checkEditReceipt(receipt, edits, method === 'preview')
}

export async function authorAndReadback(fixture: HarnessAuthoring) {
  const edits = fixture.files.map(({ before, content }) => ({ path: before.path, content, expected_sha256: before.sha256 }))
  await applyEdits(fixture, edits, 'preview')
  const unchanged = await Promise.all(fixture.files.map(({ path }) => fixture.read(path)))
  assert.deepEqual(unchanged.map(item => item.sha256), fixture.files.map(({ before }) => before.sha256), '预览不应修改业务文件')
  await assert.rejects(() => applyEdits(fixture, [{ ...edits[0], expected_sha256: '0'.repeat(64) }, ...edits.slice(1)], 'apply'),
    /资产已变化/, '过期摘要必须拒绝整批编辑')
  const afterRejected = await Promise.all(fixture.files.map(({ path }) => fixture.read(path)))
  assert.deepEqual(afterRejected.map(item => item.sha256), unchanged.map(item => item.sha256), '拒绝旧摘要后发现文件变化')
  // 即使提交回执丢失，恢复也只处理文件实际命中本次提交内容摘要的项。
  for (const { path, before, sha256 } of fixture.files) fixture.owned.set(path, { before, sha256 })
  await applyEdits(fixture, edits, 'apply')
  const saved = await Promise.all(fixture.files.map(({ path }) => fixture.read(path)))
  for (const [index, file] of fixture.files.entries()) {
    assert.ok(saved[index].sha256 === file.sha256 && editableText(saved[index]) === file.content, `保存后原文回读不一致：${file.path}`)
  }
  return { source: fixture.source, fixture: fixture.fixtureId, staleSaveRejected: true, previewWrites: 0,
    files: fixture.files.map(({ path, before, sha256 }) => ({ path, beforeSha256: before.sha256, sha256 })) }
}

function buildReceipt(value: any): BuildReceipt {
  const { experiment_id, candidate_sha256, asset_contract_sha256, notes, preview_sha256, ...receipt } = value
  return receipt
}

async function ownedBuildFiles(fixture: HarnessAuthoring) {
  const write = fixture.pendingBuild.write
  if (!write) return null
  const { receipt, outputBefore, manifestBefore, harnessBefore } = write
  const [output, manifest] = await Promise.all([fixture.read(receipt.output_path), fixture.read(harnessPath)])
  if (output.sha256 === receipt.esm_sha256 && output.sha256 !== outputBefore.sha256) {
    fixture.owned.set(receipt.output_path, { before: outputBefore, sha256: receipt.esm_sha256 })
    if (receipt.output_path !== fixture.emittedPath) {
      fixture.rebuiltOutputs.push({ path: receipt.output_path, before: outputBefore, sha256: receipt.esm_sha256 })
    }
  }
  const sameManifest = manifest.sha256 === manifestBefore.sha256
  if (!sameManifest) {
    const actual = await fixture.platform('agents/business/detail', { source: fixture.source })
    const expectedHarness = { ...harnessBefore,
      asset_builds: { ...harnessBefore.asset_builds, [receipt.entry_path]: receipt } }
    assert.deepEqual(actual.harness, expectedHarness, '构建后的 Harness 声明含有未归属本次构建的更改')
    assert.equal((await fixture.read(harnessPath)).sha256, manifest.sha256, '构建回执验证期间 Harness 又变化')
    fixture.owned.set(harnessPath, { before: fixture.manifest, sha256: manifest.sha256 })
  }
  delete fixture.pendingBuild.write
  return { output, manifest, sameManifest }
}

export async function buildAuthoredHarness(fixture: HarnessAuthoring) {
  const input = { experiment_id: fixture.source, entry_path: fixture.entryPath }
  const preview = await fixture.platform('agents/assets/build-preview', input)
  const receipt = buildReceipt(preview)
  assert.equal(preview.experiment_id, fixture.source)
  assert.equal(receipt.entry_path, fixture.entryPath)
  assert.equal(receipt.output_path, fixture.emittedPath)
  for (const value of [preview.candidate_sha256, preview.preview_sha256, preview.asset_contract_sha256, receipt.build_digest, receipt.esm_sha256]) assert.match(value, digest)
  for (const path of [fixture.entryPath, fixture.knowledgePath]) {
    const file = fixture.files.find(item => item.path === path)
    assert.ok(receipt.source_files?.some((input: { path: string, sha256: string }) => input.path === path && input.sha256 === file?.sha256),
      `构建缺少已保存的源码或知识输入：${path}`)
  }
  const unchanged = async () => {
    const [manifest, output] = await Promise.all([fixture.read(harnessPath), fixture.read(fixture.emittedPath)])
    assert.equal(manifest.sha256, fixture.manifest.sha256, '预览或拒绝请求改写了 Harness 构建声明')
    assert.equal(output.kind, 'missing', '预览或拒绝请求提前写入了构建制品')
  }
  await unchanged()
  const pinned = { ...input, expected_candidate_sha256: preview.candidate_sha256, expected_preview_sha256: preview.preview_sha256 }
  await assert.rejects(() => fixture.platform('agents/assets/build', { ...pinned, expected_candidate_sha256: '0'.repeat(64) }),
    /Harness 已变化/, '过期资产摘要必须拒绝构建')
  await unchanged()
  fixture.pendingBuild.receipt = receipt
  fixture.pendingBuild.write = { receipt, outputBefore: fixture.output, manifestBefore: fixture.manifest, harnessBefore: fixture.originalHarness }
  const built = await fixture.platform('agents/assets/build', pinned)
  assert.deepEqual(buildReceipt(built), receipt, '构建回执与预览锁定的源码和制品身份不同')
  const saved = await ownedBuildFiles(fixture)
  assert.ok(saved && !saved.sameManifest && saved.output.sha256 === receipt.esm_sha256, '构建保存后的制品或 Harness 回执缺失')
  return { source: fixture.source, entryPath: fixture.entryPath, emittedPath: fixture.emittedPath,
    marker: fixture.marker, probePath: fixture.probePath, esmSha256: receipt.esm_sha256,
    buildDigest: receipt.build_digest, manifestSha256: saved.manifest.sha256, candidateSha256: built.candidate_sha256,
    assetContractSha256: preview.asset_contract_sha256 as string,
    sourceFiles: receipt.source_files, staleBuildRejected: true }
}

/** 05 按固定版本核验全部构建回执，因此换过依赖锁的旧制品也须随候选更新。 */
export async function rebuildDeclaredHarnessAssets(fixture: HarnessAuthoring) {
  const checked = []
  for (const entryPath of Object.keys(fixture.originalHarness.asset_builds ?? {})) {
    const request = { experiment_id: fixture.source, entry_path: entryPath }
    const preview = await fixture.platform('agents/assets/build-preview', request)
    const receipt = buildReceipt(preview)
    assert.equal(receipt.entry_path, entryPath)
    assert.equal(receipt.output_path, entryPath.replace(/\.ts$/u, '.mjs'))
    assert.match(receipt.esm_sha256, digest)
    const [outputBefore, manifestBefore, detail] = await Promise.all([
      fixture.read(receipt.output_path), fixture.read(harnessPath), fixture.platform('agents/business/detail', { source: fixture.source }),
    ])
    const receiptChanged = !isDeepStrictEqual(detail.harness.asset_builds?.[entryPath], receipt)
    const rebuilt = outputBefore.sha256 !== receipt.esm_sha256 || receiptChanged
    if (rebuilt) {
      fixture.pendingBuild.write = { receipt, outputBefore, manifestBefore, harnessBefore: detail.harness }
      const built = await fixture.platform('agents/assets/build', { ...request,
        expected_candidate_sha256: preview.candidate_sha256, expected_preview_sha256: preview.preview_sha256 })
      assert.deepEqual(buildReceipt(built), receipt, '重新构建回执与预览不一致')
      const saved = await ownedBuildFiles(fixture)
      assert.equal(saved?.output.sha256, receipt.esm_sha256, '重新构建后制品摘要不一致')
      if (receiptChanged) assert.equal(saved?.sameManifest, false, '重新构建后声明未保存')
    }
    checked.push({ entryPath, outputPath: receipt.output_path, esmSha256: receipt.esm_sha256, buildDigest: receipt.build_digest, rebuilt })
  }
  return checked
}

export async function restoreAuthoredHarness(fixture: HarnessAuthoring) {
  await ownedBuildFiles(fixture)
  const owned = await Promise.all([...fixture.owned].map(async ([path, item]) => ({ ...item, current: await fixture.read(path) })))
  const edits: Edit[] = []
  for (const { before, current, sha256 } of owned) {
    if (current.sha256 === before.sha256) continue
    assert.equal(current.sha256, sha256, `恢复时发现其他修改，保留现有资产：${current.path}`)
    edits.push({ path: current.path, content: before.kind === 'missing' ? null : editableText(before), expected_sha256: sha256 })
  }
  if (edits.length) {
    await applyEdits(fixture, edits, 'preview')
    await applyEdits(fixture, edits, 'apply')
  }
  await Promise.all([...fixture.owned].map(async ([path, { before }]) =>
    assert.equal((await fixture.read(path)).sha256, before.sha256, `恢复后摘要与原件不一致：${path}`)))
  return { source: fixture.source, restoredPaths: edits.map(edit => edit.path) }
}
