import assert from 'node:assert/strict'
import { parseArgs } from 'node:util'
import { journeyAgentId } from '../tests/journey-contract.mts'

export function parsePackageArguments(argv: string[]) {
  return parseArgs({ args: argv, allowPositionals: true, options: {
    root: { type: 'string' }, environment: { type: 'string' }, agent: { type: 'string' }, kind: { type: 'string' }, output: { type: 'string' }, 'dry-run': { type: 'boolean' }, help: { type: 'boolean' },
    'sources-only': { type: 'boolean' }, 'platform-tag': { type: 'string' }, 'business-tag': { type: 'string' },
    'runtime-bundle': { type: 'string' }, 'plugin-originals': { type: 'string' }, 'resilience-report': { type: 'string' }, 'accept-risk': { type: 'boolean' }, 'release-candidate': { type: 'boolean' },
    'reuse-platform': { type: 'string' }, 'journey-standalone': { type: 'boolean' }, 'plugin-publications': { type: 'string' }, 'target-platform-url': { type: 'string' },
    preflight: { type: 'boolean' }, auto: { type: 'boolean' }, resume: { type: 'string' }, json: { type: 'boolean' },
  } })
}

export type PackageArguments = ReturnType<typeof parsePackageArguments>['values']

export function validatePackageExecution(command: string, values: PackageArguments) {
  if (values.resume !== undefined) {
    assert.ok(command === 'package' && values.resume && Object.keys(values).every(key => ['root', 'resume', 'json'].includes(key)),
      '使用 package --resume <批次 ID> [--json]')
    return
  }
  if (!values.auto && !values.preflight) return
  assert.ok(command === 'package' && values.environment && values['release-candidate'] && !values['dry-run'] && !values['reuse-platform']
    && !(values.auto && values.preflight), '自动出包和输入预检使用 --release-candidate，须单独选择 --auto 或 --preflight')
  if (values.auto) {
    assert.ok(values.kind === 'all' && values.agent && (values['target-platform-url'] || values['journey-standalone']),
      '--auto 需要 --kind all、--agent 及独立包的目标地址或旅程种子')
  }
}

function validatePlatformReuse(path: string | undefined, candidate: boolean, kind: string) {
  if (path !== undefined && (!path || !candidate || kind !== 'platform')) {
    throw Error('--reuse-platform 仅用于 package --release-candidate --kind platform')
  }
}

export function packageKind(command: string, values: PackageArguments) {
  const kind = values.kind ?? (values.agent ? 'agent' : 'platform')
  const releaseCandidate = command === 'package' && values['release-candidate'] === true
  validatePlatformReuse(values['reuse-platform'], releaseCandidate, kind)
  if (values['journey-standalone'] && (!releaseCandidate || kind !== 'all' || values.agent !== journeyAgentId)) {
    throw Error('--journey-standalone 需要 package --release-candidate --kind all --agent security-operations-expert')
  }
  if (values['target-platform-url'] !== undefined && (!values['target-platform-url'] || command !== 'package' || kind === 'platform' || values['journey-standalone'])) {
    throw Error('--target-platform-url 仅用于指定目标平台的独立包，不能与 --journey-standalone 一起使用')
  }
  if (values['plugin-publications'] !== undefined && (!releaseCandidate || !values['plugin-publications'])) throw Error('--plugin-publications 仅用于七仓正式候选')
  if (command !== 'package' && (values['resilience-report'] !== undefined || values['accept-risk'] || values['release-candidate'])) throw Error('resilience 报告、风险参数与 --release-candidate 仅用于 package')
  return kind
}

export function validateSourceLockCommand(command: string, count: number, values: PackageArguments) {
  if (count !== 1 || command !== 'lock' || values.environment || values.kind || values.agent || values.output) {
    throw Error('使用 lock --sources-only [--dry-run]')
  }
}

export function validateReleasePackage(candidate: boolean | undefined, acceptRisk: boolean | undefined, kind: string) {
  if (!candidate) return
  if (acceptRisk) throw Error('正式候选要求通过 resilience 验收')
  if (!['platform', 'all'].includes(kind)) throw Error('正式候选须包含平台包，使用 --kind platform 或 --kind all')
}

export function checkLockArgs(positionals: string[], values: PackageArguments, allowed: string[]) {
  assert.ok(positionals.length === 1 && positionals[0] === 'lock' && Object.keys(values).every(key => allowed.includes(key)),
    '请用 hep-lab lock --help 核对锁更新参数')
}
