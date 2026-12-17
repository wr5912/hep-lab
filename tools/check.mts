import { execFileSync, spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { repositoryPaths } from './hep-lab-space.mts'

const root = fileURLToPath(new URL('..', import.meta.url))
const paths = { control: '.', platform: repositoryPaths.platform, data: repositoryPaths.data,
  manager: repositoryPaths.platform_manager_dsh_home, business: repositoryPaths.business_agents }
const entry = '.hep/hooks/hep-check'
const registry = '.hep/checks.json'
type Report = { root: string; ok: boolean; checker?: unknown; error?: string }

function registered(path: string, id: string, staged: boolean) {
  const bytes = staged ? execFileSync('git', ['-C', path, 'show', `:${registry}`]) : readFileSync(join(path, registry))
  const { checks } = JSON.parse(bytes.toString('utf8'))
  if (!Array.isArray(checks) || !checks.length || checks.some(item => typeof item !== 'string')) {
    throw Error(`仓库缺少有效的检查清单 ${registry}`)
  }
  return checks.includes(id)
}

function executeCheck(path: string, args: string[], json: boolean): Report {
  const result = spawnSync(join(path, entry), args, { cwd: path, encoding: 'utf8',
    stdio: ['inherit', json ? 'pipe' : 'inherit', 'inherit'], maxBuffer: 32 * 1024 * 1024 })
  if (result.error) throw Error(`无法执行 ${entry}：${result.error.message}`)
  if (!json) return { root: path, ok: result.status === 0 }
  const report = result.stdout && JSON.parse(result.stdout)
  const repository = report?.repositories?.[0]
  if (report?.schema_version !== 1 || report.repositories?.length !== 1 || repository?.root !== path
    || typeof repository.ok !== 'boolean' || report.ok !== repository.ok || repository.ok !== (result.status === 0)) {
    throw Error(`${entry} 未生成该仓库的有效检查报告`)
  }
  return { ...repository, ...(report.checker ? { checker: report.checker } : {}) }
}

function checkRepositories(names: string[], args: string[], json: boolean, id?: string, staged = false) {
  const repositories: Report[] = []
  const skipped: string[] = []
  for (const name of names) {
    const path = resolve(root, paths[name as keyof typeof paths])
    try {
      if (id && !registered(path, id, staged)) {
        skipped.push(name)
        continue
      }
      repositories.push(executeCheck(path, args, json))
    } catch (error) {
      const message = (error as Error).message
      console.error(`${path}  ERROR  ${message}`)
      repositories.push({ root: path, ok: false, error: message })
    }
  }
  return { repositories, skipped }
}

function printJsonReport(result: ReturnType<typeof checkRepositories>, ok: boolean, durationMs: number) {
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

function main(argv: string[]) {
  const { values, args } = parseCheckArguments(argv)
  if (values.help) {
    console.log('用法：tools/hep-lab check [--repo control|platform|data|manager|business] [--id ID] [--changed] [--strict] [--inventory] [--json]\n默认逐仓执行。可重复指定 --repo。指定 --id 时仅执行已登记该规则的仓库。')
    return 0
  }
  const names = [...new Set((values.repo as string[] | undefined) ?? Object.keys(paths))]
  for (const name of names) if (!Object.hasOwn(paths, name)) throw Error(`未知仓库：${name}`)
  const started = Date.now()
  const json = Boolean(values.json && !values.version)
  const result = checkRepositories(names, args, json, values.id as string | undefined, values.point === 'H')
  const { repositories, skipped } = result
  if (!repositories.length) throw Error(`所选仓库均未登记 ${values.id}`)
  const ok = repositories.every(item => item.ok)
  if (json) printJsonReport(result, ok, Date.now() - started)
  else if (skipped.length) console.error(`未登记 ${values.id} 的仓库：${skipped.join('、')}`)
  return ok ? 0 : 1
}

try { process.exitCode = main(process.argv.slice(2)) }
catch (error) { console.error(`hep check: ${(error as Error).message}`); process.exitCode = 2 }
