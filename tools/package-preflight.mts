import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { lstatSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { verifyWorkspaceLayout } from './hep-lab-space.mts'
import { capacityProblem, volumeBudgets } from '../harness-engineering-platform/packages/tooling/hep-deploy/storage-capacity.mts'
import { readBusinessManifest, verifyBusinessAssetCatalog } from '../harness-engineering-platform/packages/host/hep-assets/contracts/business-asset-contract.ts'
import type { releasePlan } from '../harness-engineering-platform/packages/tooling/hep-deploy/release-config.mts'

export function assertActiveBusinessConsumers(business: string, consumers: Record<string, unknown>) {
  const agents = readBusinessManifest(business)?.agents ?? []
  const current = new Set(agents.filter(item => item.status === 'active').map(item => 'business:' + item.agent_id))
  for (const target of Object.keys(consumers)) {
    if (target.startsWith('business:') && !current.has(target)) throw Error(`插件消费方未登记为现役业务智能体：${target}`)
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

function knownBytes(directory: string) {
  if (!lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()) return 0
  const size = execFileSync('du', ['--apparent-size', '--block-size=1', '--summarize', '--', directory], { timeout: 15_000, encoding: 'utf8' })
  return Number(size.split(/\s/u)[0])
}

function packageCapacity(program: string, output: string, plan: ReturnType<typeof releasePlan>, kind: string) {
  const archive = statSync(plan.platform.imageArchive)
  const prepared = kind !== 'agent' ? knownBytes(plan.platform.assetsDir) : 0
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
  const capacity = packageCapacity(program, output, plan, kind)
  return { status: 'passed', environment: plan.environment, image: plan.image, capacity }
}
