import { execFile, execFileSync } from 'node:child_process'
import { readFileSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { checkRole, requiredAt, verifyRegistry, verifyResults, type CheckRole } from '../harness-engineering-platform/scripts/check/repository-checks.mts'
import { registryIds, rules } from '../harness-engineering-platform/scripts/check/rules.mts'
import type { Point } from '../harness-engineering-platform/scripts/check/types.mts'
import { repositoryPathsFor } from './hep-lab-space.mts'

const root = fileURLToPath(new URL('..', import.meta.url))
const repositoryEntry = '.hep/hooks/hep-check'
const registry = '.hep/checks.json'
type Report = { root: string; ok: boolean; checker?: unknown; error?: string }

function pathsByRole(workspace: string) {
  const paths = repositoryPathsFor(workspace)
  return { control: '.', platform: paths.platform, data: paths.data, manager: paths.platform_manager_dsh_home,
    business: paths.business_agents, ...(paths.platform_plugins && paths.business_plugins
      ? { platformPlugins: paths.platform_plugins, businessPlugins: paths.business_plugins } : {}) } satisfies Partial<Record<CheckRole, string>>
}

function registration(path: string, role: CheckRole, staged: boolean) {
  const inferredRole = checkRole(path)
  if (realpathSync(path) !== path || inferredRole && inferredRole !== role) throw Error('仓库实体根与检查身份不符')
  const top = execFileSync('git', ['-C', path, 'rev-parse', '--show-toplevel'], { encoding: 'utf8', timeout: 5_000, stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  if (top !== path) throw Error('目录不是独立 Git 工作树')
  const bytes = staged ? execFileSync('git', ['-C', path, 'show', `:${registry}`]) : readFileSync(join(path, registry))
  verifyRegistry(role, registryIds(bytes))
}

async function executeCheck(workspace: string, path: string, role: CheckRole, args: string[], json: boolean, point: Point, expected: string[]): Promise<Report> {
  const version = args.includes('--version')
  const useWorkspaceChecker = role === 'platformPlugins' || role === 'businessPlugins'
  const entry = useWorkspaceChecker ? join(workspace, 'harness-engineering-platform/scripts/check/runner.mts') : join(path, repositoryEntry)
  const [executable, ...prefix] = useWorkspaceChecker ? [process.execPath, entry, '--root', path] : [entry]
  const command = json || version ? args : [...args, '--json']
  const result = await new Promise<{ status: number; stdout: string }>((done, fail) => {
    const child = execFile(executable!, [...prefix, ...command], { cwd: path, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 },
      (error, stdout) => {
        if (error && typeof error.code !== 'number') fail(Error(`无法执行 ${entry}：${error.message}`))
        else done({ status: typeof error?.code === 'number' ? error.code : 0, stdout })
      })
    child.stderr?.pipe(process.stderr, { end: false })
    if (version) child.stdout?.pipe(process.stdout, { end: false })
    child.stdin?.end()
  })
  if (version) return { root: path, ok: result.status === 0 }
  const report = result.stdout && JSON.parse(result.stdout)
  const repository = report?.repositories?.[0]
  if (report?.schema_version !== 1 || report.repositories?.length !== 1 || repository?.root !== path
    || typeof repository.ok !== 'boolean' || report.ok !== repository.ok || repository.ok !== (result.status === 0)) {
    throw Error(`${entry} 未生成该仓库的有效检查报告`)
  }
  if (repository.ok) verifyResults(repository, point, expected)
  if (!json) {
    console.log(path, repository.ok ? 'PASS' : 'FAIL')
    if (!repository.ok) console.error(JSON.stringify(repository.error ?? repository.checks, null, 2))
  }
  return { ...repository, ...(report.checker ? { checker: report.checker } : {}) }
}

async function checkRepositories(workspace: string, paths: Partial<Record<CheckRole, string>>, names: CheckRole[], args: string[], json: boolean, id?: string, point: Point = 'L') {
  const run = async (name: CheckRole) => {
    const path = resolve(workspace, paths[name]!)
    try {
      registration(path, name, point === 'H')
      const expected = requiredAt(name, rules, point, id, args.some(item => item.startsWith('--commit-msg')))
      if (!expected.length && !args.includes('--version')) {
        return undefined
      }
      return await executeCheck(workspace, path, name, args, json, point, expected)
    } catch (error) {
      const message = (error as Error).message
      console.error(`${path}  ERROR  ${message}`)
      return { root: path, ok: false, error: message }
    }
  }
  const outputs: Array<Report | undefined> = []
  let next = 0
  const worker = async () => {
    while (next < names.length) {
      const index = next++
      outputs[index] = await run(names[index]!)
    }
  }
  const parallel = args.includes('--inventory') && json && point === 'L' ? 2 : 1
  await Promise.all(Array.from({ length: parallel }, worker))
  return { repositories: outputs.filter((item): item is Report => item !== undefined), skipped: names.filter((_, index) => !outputs[index]) }
}

export function inventoryWorkspaceChecks(workspace: string, noCache = false) {
  const paths = pathsByRole(workspace)
  return checkRepositories(workspace, paths, Object.keys(paths) as CheckRole[], ['--inventory', '--strict', '--json', ...(noCache ? ['--no-cache'] : [])], true)
}

function printJsonReport(result: Awaited<ReturnType<typeof checkRepositories>>, ok: boolean, durationMs: number) {
  const { repositories, skipped } = result
  const checkers = new Map(repositories.filter(item => item.checker).map(item => [JSON.stringify(item.checker), item.checker]))
  console.log(JSON.stringify({ schema_version: 1, ok, durationMs, repositories,
    ...(checkers.size === 1 ? { checker: checkers.values().next().value } : {}), ...(skipped.length ? { skipped } : {}) }, null, 2))
}

function parseCheckArguments(argv: string[]) {
  const { values, tokens } = parseArgs({ args: argv, strict: false, tokens: true, options: {
    repo: { type: 'string', multiple: true }, id: { type: 'string' }, point: { type: 'string' },
    json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' }, version: { type: 'boolean' },
  } })
  if (values.help) return { values, args: [] }
  const consumed = new Set<number>()
  for (const token of tokens) {
    if (token.kind !== 'option') continue
    if (token.name === 'root') throw Error('请使用 --repo 选择工作区仓库')
    if (token.name !== 'repo') continue
    consumed.add(token.index)
    if (!token.inlineValue) consumed.add(token.index + 1)
  }
  return { values, args: argv.filter((_, index) => !consumed.has(index)) }
}

async function main(argv: string[]) {
  const { values, args } = parseCheckArguments(argv)
  if (values.help) {
    console.log('用法：tools/hep-lab check [--repo control|platform|data|manager|business|platformPlugins|businessPlugins] [--id ID] [--changed] [--strict] [--inventory] [--no-cache] [--json]\n默认检查来源清单中的仓库。可重复指定 --repo。指定 --id 时按仓库职责与执行阶段核对适用范围。')
    return 0
  }
  const paths = pathsByRole(root)
  const names = [...new Set((values.repo as CheckRole[] | undefined) ?? Object.keys(paths) as CheckRole[])]
  for (const name of names) if (!Object.hasOwn(paths, name)) throw Error(`未知仓库：${name}`)
  const started = Date.now()
  const json = Boolean(values.json && !values.version)
  const result = await checkRepositories(root, paths, names, args, json, values.id as string | undefined, values.point as Point | undefined)
  const { repositories, skipped } = result
  if (!repositories.length) throw Error(`所选仓库在此阶段无适用检查 ${values.id ?? ''}`)
  const ok = repositories.every(item => item.ok)
  if (json) printJsonReport(result, ok, Date.now() - started)
  else if (skipped.length) console.error(`当前检查不适用的仓库：${skipped.join('、')}`)
  return ok ? 0 : 1
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.exitCode = await main(process.argv.slice(2)) }
  catch (error) { console.error(`hep check: ${(error as Error).message}`); process.exitCode = 2 }
}
