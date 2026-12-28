import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join, matchesGlob, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { repositoryPathsFor } from '../tools/hep-lab-space.mts'
import { sourceAssertionFindings } from '../harness-engineering-platform/scripts/check/source-assertions.mts'

const testFile = /(?:^|\/)(?:test|test[-_][^/]*)\.(?:[cm]?[tj]sx?|py)$|\.(?:test|spec)\.[cm]?[tj]sx?$|_test\.py$/
const excluded = /(?:^|\/)(?:node_modules|fixtures|lib|dist|archive|artifacts|evidence|screenshots)\//
const fixTitle = /(?:\b(?:fix|regression|bug)\b|修复|回归|纠正)/i
const outputAssertion = /(?:assert\.(?:match|doesNotMatch|equal|strictEqual)|\bassert\b|\bexpect\().*(?:\b(?:stdout|stderr|message|innerText|textContent)\b|\.toHaveText\()/

type Timing = { durationMs: number, evidence: string }
type AuditFile = { path: string, runner: 'pytest' | 'node:test' | 'vitest' | 'script', suites: string[], durationMs: number | null,
  evidence?: string, textAssertionLines: number[], sourceTextAssertionLines: number[], fixCommitCandidates: string[] }

function git(root: string, args: string[]) {
  return execFileSync('git', ['-C', root, '-c', 'core.quotepath=false', ...args], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 })
}

function recentFixes(root: string, files: string[]) {
  const wanted = new Set(files)
  const results = new Map<string, string[]>()
  const history = git(root, ['log', '--since=90.days', '--no-merges', '--no-renames', '--format=%x1e%H%x00%s', '--name-only', '-z'])
  for (const commit of history.split('\x1e')) {
    const [identifier, title, ...paths] = commit.split('\0')
    if (!identifier || !fixTitle.test(title ?? '')) continue
    for (const path of new Set(paths.map(value => value.trim()).filter(value => wanted.has(value)))) {
      const matched = results.get(path) ?? []
      matched.push(identifier.trim())
      results.set(path, matched)
    }
  }
  return results
}

export function auditWorkspace(root: string, timings: Record<string, Timing> = {}) {
  const repositories = Object.entries({ control: '.', ...repositoryPathsFor(root) }).map(([repository, relative]) => {
    const directory = join(root, relative)
    const files = git(directory, ['ls-files', '-z', '--cached']).split('\0')
      .filter(path => testFile.test(path) && !excluded.test(path) && existsSync(join(directory, path)))
    const history = recentFixes(directory, files)
    const registry = JSON.parse(readFileSync(join(directory, '.hep/checks.json'), 'utf8')) as { test_suites?: Record<string, string[]> }
    const audited: AuditFile[] = files.map(path => {
      const timing = timings[`${repository}/${path}`]
      const source = readFileSync(join(directory, path), 'utf8')
      const runner = path.endsWith('.py') ? 'pytest' : /(?:['"]vitest['"]|from ['"]@vitest\/)/.test(source) ? 'vitest'
        : /['"]node:test['"]/.test(source) ? 'node:test' : 'script'
      return { path, runner,
        suites: Object.entries(registry.test_suites ?? {}).filter(([, patterns]) => patterns.some(pattern => matchesGlob(path, pattern))).map(([name]) => name),
        durationMs: timing?.durationMs ?? null, evidence: timing?.evidence,
        textAssertionLines: source.split('\n').flatMap((line, index) => outputAssertion.test(line) ? [index + 1] : []),
        sourceTextAssertionLines: sourceAssertionFindings(path, source).flatMap(item => item.line === undefined ? [] : [item.line]),
        fixCommitCandidates: history.get(path) ?? [] }
    })
    return { repository, head: git(directory, ['rev-parse', 'HEAD']).trim(), files: audited }
  })
  const files = repositories.flatMap(repo => repo.files)
  return { schemaVersion: 1, generatedAt: new Date().toISOString(), basis: '当前 Git 索引路径与工作树套件登记；历史记录以 90 天的修复提交标题为线索',
    totals: { files: files.length, unregistered: files.filter(file => !file.suites.length).length,
      measured: files.filter(file => file.durationMs !== null).length, textAssertionCandidates: files.filter(file => file.textAssertionLines.length).length,
      sourceTextAssertionFiles: files.filter(file => file.sourceTextAssertionLines.length).length,
      fixCommitCandidates: files.filter(file => file.fixCommitCandidates.length).length }, repositories }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: { root: { type: 'string' }, timings: { type: 'string' } } })
  const root = resolve(values.root ?? fileURLToPath(new URL('../', import.meta.url)))
  const timings = values.timings ? JSON.parse(readFileSync(values.timings, 'utf8')) : undefined
  process.stdout.write(JSON.stringify(auditWorkspace(root, timings), null, 2) + '\n')
}
