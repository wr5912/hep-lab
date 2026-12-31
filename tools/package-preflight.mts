import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { lstatSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { repositoryPathsFor, verifyWorkspaceLayout } from './hep-lab-space.mts'
import { runPackageProcess } from './package-process.mts'
import { capacityProblem, volumeBudgets } from '../harness-engineering-platform/packages/tooling/hep-deploy/storage-capacity.mts'
import { readBusinessManifest, verifyBusinessAssetCatalog } from '../harness-engineering-platform/packages/host/hep-assets/contracts/business-asset-contract.ts'
import { dataPath } from '../harness-engineering-platform/packages/host/hep-assets/contracts/asset-files.ts'
import { readHarnessDeclaration } from '../harness-engineering-platform/packages/host/hep-assets/contracts/harness-runtime-config.ts'
import { readCompositions } from '../harness-engineering-platform/packages/host/hep-mcp/contracts/composition-catalog.ts'
import type { releasePlan } from '../harness-engineering-platform/packages/tooling/hep-deploy/release-config.mts'

export function verifyPackageWorkspaceEnvironment(root: string, env = process.env) {
  const paths = repositoryPathsFor(root)
  const program = join(root, paths.platform), data = join(root, paths.data)
  const sources = { HEP_LAB_ROOT: root, HARNESS_PROGRAM_ROOT: program, HEP_PROGRAM_ROOT: program, HEP_ROOT: program,
    HARNESS_ASSET_ROOT: data, HEP_ASSET_ROOT: data, HEP_DATA_ROOT: data,
    HARNESS_MANAGER_DSH_HOME: join(root, paths.platform_manager_dsh_home),
    HARNESS_BUSINESS_AGENTS_ROOT: join(root, paths.business_agents),
    HARNESS_MANAGER_WORKSPACE_ROOT: dirname(join(root, paths.business_agents)) }
  for (const [key, expected] of Object.entries(sources)) {
    const configured = env[key]
    if (configured && resolve(configured) !== expected) {
      throw Error(`当前环境绑定到另一工作区（${key}），请在目标七仓检出的独立命令环境中加载 tools/hep-env.sh`)
    }
  }
}

export function assertActiveBusinessConsumers(business: string, consumers: Record<string, unknown>) {
  const agents = readBusinessManifest(business)?.agents ?? []
  const current = new Set(agents.filter(item => item.status === 'active').map(item => 'business:' + item.agent_id))
  for (const target of Object.keys(consumers)) {
    if (target.startsWith('business:') && !current.has(target)) throw Error(`插件消费方未登记为现役业务智能体：${target}`)
  }
}

export async function assertCandidateReportSources(program: string, data: string, business: string, commit: string) {
  const entry = join(data, 'mcp/shared/fault-report-v3/verify-wiring.mjs')
  if (!lstatSync(entry, { throwIfNoEntry: false })?.isFile()) {
    const report = ['inspection', 'diagnostic'].some(domain => lstatSync(join(data, 'mcp/shared', domain, 'report.py'), { throwIfNoEntry: false }))
    const catalog = join(data, 'mcp/compositions.json')
    const reportIds = new Set(['inspection-routine', 'inspection-deep', 'troubleshooting-device-offline', 'troubleshooting-business-access'])
    const published = lstatSync(catalog, { throwIfNoEntry: false })?.isFile()
      && readCompositions(catalog).catalog.compositions.some(item => item.published && reportIds.has(item.id))
    assert.ok(!report && !published, '正式候选缺少数据仓的报告模板核验入口')
    return
  }
  const { verifyReportPublications } = await import(pathToFileURL(entry).href)
  await verifyReportPublications(data, program, business, commit)
}

export async function assertActiveBuildCompilers(program: string, business: string) {
  const agents = readBusinessManifest(business)?.agents ?? []
  let expected: unknown
  for (const agent of agents.filter(item => item.status === 'active')) {
    const file = `${agent.path}/harness.yaml`
    const harness = readHarnessDeclaration(readFileSync(dataPath(business, file), 'utf8'))
    for (const [entry, receipt] of Object.entries<{ compiler: unknown }>(harness.asset_builds ?? {})) {
      if (!expected) {
        const module = pathToFileURL(join(program, 'packages/host/hep-engineering/src/asset-compiler.ts')).href
        const { assetCompiler } = await import(module) as typeof import('../harness-engineering-platform/packages/host/hep-engineering/src/asset-compiler.ts')
        expected = assetCompiler(program).receipt
      }
      if (!isDeepStrictEqual(receipt.compiler, expected)) {
        throw Error(`${file} 的构建回执 ${entry} 与当前编译器或平台依赖锁不符，请重新受控构建`)
      }
    }
  }
}

export function packageCheckSourceReady(program: string) {
  const entry = join(program, 'packages/host/hep-assets/lib/source.js')
  return Boolean(lstatSync(entry, { throwIfNoEntry: false })?.isFile())
}

function executable(argv: string[], label: string) {
  try {
    execFileSync(argv[0]!, argv.slice(1), { stdio: 'ignore', timeout: 15_000 })
  } catch { throw Error(`打包执行环境缺少可用的${label}`) }
}

async function knownBytes(directory: string) {
  if (!lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()) return 0
  console.error('hep-lab package 正在测量平台离线资源目录体积')
  const output = await runPackageProcess(directory, 'du', ['--apparent-size', '--block-size=1', '--summarize', '--', '.'], { capture: true })
  const size = Number(output.match(/^(\d+)\s/u)?.[1])
  assert.ok(Number.isSafeInteger(size) && size >= 0, '平台离线资源目录体积无效')
  return size
}

async function packageCapacity(program: string, output: string, plan: ReturnType<typeof releasePlan>, kind: string) {
  const archive = statSync(plan.platform.imageArchive)
  const prepared = kind !== 'agent' ? await knownBytes(plan.platform.assetsDir) : 0
  const copies = kind === 'all' ? 2 : 1
  const budgets = volumeBudgets([
    { path: join(program, '.tmp/work'), bytes: archive.size + prepared, entries: 0 },
    { path: output, bytes: copies * archive.size, entries: copies },
  ])
  for (const volume of budgets) {
    const problem = capacityProblem(volume)
    if (problem) throw Error(`出包空间不足，已知资源下限：${problem}`)
  }
  return { measurement: 'known-pack-inputs', volumes: budgets }
}

export async function packageInputPreflight(input: {
  root: string; program: string; data: string; business: string; output: string
  plan: ReturnType<typeof releasePlan>; kind: string; consumers: Record<string, unknown>
}) {
  const { root, program, data, business, kind, plan, consumers, output } = input
  const verification = await verifyWorkspaceLayout(root, true)
  assert.ok(verification.valid, verification.issues.join('\n'))
  for (const [argv, label] of [
    [['git', '--version'], ' Git'],
    [[process.execPath, '--version'], ' Node'],
    [[process.env.HEP_PNPM || 'pnpm', '--version'], ' pnpm'],
    [[process.env.HEP_PYTHON || 'python3', '--version'], ' Python'],
    [['docker', 'version', '--format', '{{.Server.Version}}'], ' Docker 服务'],
    [['docker', 'compose', 'version'], ' Docker Compose'],
  ] as const) executable([...argv], label)
  verifyBusinessAssetCatalog(business)
  assertActiveBusinessConsumers(business, consumers)
  const { assertAgentResourceLayout, assertPlatformResourceLayout } = await import('../harness-engineering-platform/packages/tooling/hep-deploy/release-config.mts')
  assertPlatformResourceLayout(plan)
  if (kind === 'all') assertAgentResourceLayout(plan)
  const { verifyWorkspaceBusinessArtifacts } = await import('../harness-engineering-platform/packages/tooling/hep-deploy/workspace-artifacts.mts')
  const { verifyFrozenCompositionSources } = await import('../harness-engineering-platform/packages/tooling/hep-deploy/frozen-compositions.mts')
  verifyWorkspaceBusinessArtifacts(business, data)
  verifyFrozenCompositionSources(data)
  const capacity = await packageCapacity(program, output, plan, kind)
  return { status: 'passed', environment: plan.environment, image: plan.image, capacity }
}
