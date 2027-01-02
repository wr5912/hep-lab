import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const validation = '21-validation-and-review.md'
const baseline = '22-feature-baseline.md'
const digest = (data: Buffer | string) => createHash('sha256').update(data).digest('hex')
const readJson = (file: URL | string) => JSON.parse(readFileSync(file, 'utf8'))
type Feature = { id: string; title: string; pluginIds: string[]; architectureScenarios: string[] }
type Scenario = { id: string }
type Mapping = { architectureVersion: string; sourceDocuments: Record<string, string>; features: Feature[]; scenarios: Scenario[] }

// 只冻结两章声明的事实。补充关联、套件和诊断检查点由工作区独立校验。
export function projection(mapping: Mapping) {
  return {
    version: mapping.architectureVersion,
    documents: [validation, baseline].map(key => [key, mapping.sourceDocuments[key]]),
    features: mapping.features.map(({ id, title, pluginIds, architectureScenarios }) =>
      [id, title, [...pluginIds].sort(), [...architectureScenarios].sort()]),
    anchors: mapping.scenarios.map(({ id }) => validation + '#' + id).sort(),
  }
}

export const fingerprint = (mapping: Mapping) => digest(JSON.stringify(projection(mapping)))

function references(row: string, chapter: string) {
  const ids = new Set<string>()
  const links = [...row.matchAll(/\[\[([\w-]+)#([A-Z]{1,2}\d\d)\b[^\]]*\]\]/gu)]
  for (const [index, link] of links.entries()) {
    if (link[1] !== chapter) continue
    const end = link[2]
    const previous = links[index - 1]
    if (previous && row.slice(previous.index + previous[0].length, link.index).trim() === '—') {
      const start = previous[2], prefix = end.slice(0, -2)
      assert.ok(previous[1] === chapter && start.slice(0, -2) === prefix && start < end, '章节编号范围无效')
      for (let n = Number(start.slice(-2)); n < Number(end.slice(-2)); n++) ids.add(prefix + String(n).padStart(2, '0'))
    }
    ids.add(end)
  }
  return [...ids]
}

export function readBaseline(directory: string): Mapping {
  const manifest = readJson(join(directory, 'manifest.json'))
  const sourceDocuments: Record<string, string> = {}
  function chapter(name: string) {
    const contents = readFileSync(join(directory, name))
    const entries = manifest.files.filter((item: { path: string }) => item.path === name)
    assert.equal(entries.length, 1, name)
    sourceDocuments[name] = digest(contents)
    assert.equal(entries[0].sha256, sourceDocuments[name], name + ' 与清单摘要不符')
    return contents.toString('utf8').split(/\r?\n/)
  }
  const coverage = chapter(validation)
  const definitions = chapter(baseline)
  const scenarios = coverage.flatMap(line => {
    const heading = /^### ([A-Z]{2}\d{2})$/.exec(line)
    return heading ? [{ id: heading[1] }] : []
  })
  assert.equal(scenarios.length, manifest.acceptanceCases)
  assert.equal(new Set(scenarios.map(item => item.id)).size, scenarios.length, '用例锚点重复')
  const features = definitions.flatMap(line => {
    const heading = /^#### (BF\d\d)｜(.+)$/.exec(line)
    if (!heading) return []
    const [, id, title] = heading
    const rows = definitions.filter(row => row.startsWith('| **' + id + ' '))
    const cases = coverage.filter(row => row.startsWith('| [[22-feature-baseline#' + id + '｜'))
    assert.equal(rows.length, 1, id + ' 功能定义')
    assert.equal(cases.length, 1, id + ' 用例对照')
    return [{ id, title, pluginIds: references(rows[0], '06-plugin-catalog'),
      architectureScenarios: references(cases[0], '21-validation-and-review') }]
  })
  return { architectureVersion: manifest.documentVersion, sourceDocuments, features, scenarios }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  assert.ok(process.argv[2], '用法 node tests/features/baseline.mts <架构资料目录>')
  const source = readBaseline(process.argv[2])
  const inventory = readJson(new URL('./index.json', import.meta.url))
  assert.deepEqual(projection(inventory), projection(source), '索引与架构原文不符')
  assert.equal(inventory.sourceProjectionSha256, fingerprint(source), '来源摘要与索引不符')
  console.log(JSON.stringify({ version: source.architectureVersion, features: source.features.length,
    scenarios: source.scenarios.length, sourceDocuments: source.sourceDocuments, sourceProjectionSha256: fingerprint(source) }))
}
