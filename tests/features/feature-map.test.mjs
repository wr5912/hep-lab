import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { test } from 'node:test'
import { journeyContract } from '../journey-contract.mts'
import { suiteNames } from '../runner.mts'

const readText = (path) => readFileSync(new URL(path, import.meta.url), 'utf8')
const inventory = JSON.parse(readText('./index.json'))
const catalog = JSON.parse(readText('../../harness-engineering-platform/packages/host/hep-context/resources/plugin-catalog.json'))
const featureReadme = readText('./README.md')

const sorted = (values) => [...values].sort()
const identifiers = (prefix, count) => Array.from(
  { length: count }, (_, index) => prefix + String(index + 1).padStart(2, '0'),
)
const checkpointKey = (journey, checkpoint) => journey + '/' + checkpoint

const expectedScenarioGroups = {
  AS: 8, AU: 5, BC: 25, CT: 9, CV: 16, DB: 17, DE: 7, DL: 10,
  EN: 40, FB: 18, IN: 9, MC: 9, MI: 9, NA: 9, TS: 8,
}

test('功能说明和目录覆盖 v4.4 的 BF01 到 BF32', () => {
  assert.equal(inventory.schemaVersion, 1)
  assert.equal(inventory.architectureVersion, '4.4')
  assert.deepEqual(Object.keys(inventory.sourceDocuments), [
    '21-validation-and-review.md', '22-feature-baseline.md',
  ])
  for (const digest of Object.values(inventory.sourceDocuments)) assert.match(digest, /^[a-f0-9]{64}$/)

  const names = readdirSync(new URL('.', import.meta.url)).filter(name => name.startsWith('BF'))
  const nodes = new Set(catalog.nodes.map(node => node.id))
  const replacements = new Map(catalog.retiredNodes.map(({ id, replacement }) => [id, replacement]))
  const coveredNodes = new Set()
  const coveredRetirements = new Set()
  assert.equal(nodes.size, 25)
  assert.deepEqual(Object.fromEntries(replacements), { H21: 'H18', H22: 'H19', H23: 'H20' })
  for (const [id, replacement] of replacements) {
    assert.ok(!nodes.has(id) && nodes.has(replacement), id)
  }
  assert.deepEqual(inventory.features.map(feature => feature.id), identifiers('BF', 32))
  assert.deepEqual(sorted(inventory.features.map(feature => feature.file)), sorted(names))
  assert.ok(readText('../README.md').includes('(features/README.md)'))

  for (const feature of inventory.features) {
    assert.match(feature.file, new RegExp('^' + feature.id + '-[a-z-]+\\.md$'))
    assert.ok(featureReadme.includes(`[${feature.title}](${feature.file})`), feature.id)
    assert.ok(suiteNames.includes(feature.suite), feature.suite)
    const doc = readText('./' + feature.file)
    const pluginIds = [...feature.pluginIds, ...feature.additionalPluginIds]
    assert.equal(new Set(pluginIds).size, pluginIds.length, feature.id)
    for (const id of pluginIds) {
      const replacement = replacements.get(id)
      const active = replacement ?? id
      assert.ok(nodes.has(active), id)
      if (replacement) {
        assert.ok(pluginIds.includes(replacement), id + ' → ' + replacement)
        coveredRetirements.add(id)
      }
      assert.match(doc, new RegExp('\\b' + id + '\\b'))
      coveredNodes.add(active)
    }
    assert.equal(doc.split('\n')[0], `# ${feature.id} ${feature.title}`)
    for (const section of ['从哪里进入', '验证步骤', '通过判据', '对应旅程检查点', '限制与清理']) {
      assert.ok(doc.includes('\n## ' + section + '\n'), feature.id + '/' + section)
    }
    assert.match(doc, new RegExp(`^\\./tools/hep-lab workspace test ${feature.suite} (?:.* )?--report `, 'm'))
  }
  assert.deepEqual(coveredNodes, nodes)
  assert.deepEqual(coveredRetirements, new Set(replacements.keys()))
})

test('编号映射完整覆盖 199 个验收用例并保留原始与补充关联', () => {
  assert.deepEqual(inventory.scenarioGroups, expectedScenarioGroups)
  const expectedScenarios = Object.entries(expectedScenarioGroups).flatMap(([key, count]) => identifiers(key, count))
  assert.deepEqual(sorted(inventory.scenarios.map(scenario => scenario.id)), sorted(expectedScenarios))

  const originalScenarios = new Set()
  const additionalScenarios = []
  for (const scenario of inventory.scenarios) {
    assert.ok(Number.isInteger(scenario.chapter21Line) && scenario.chapter21Line > 0, scenario.id)
  }
  for (const feature of inventory.features) {
    const doc = readText('./' + feature.file)
    assert.ok(feature.architectureScenarios.length, feature.id)
    assert.equal(new Set(feature.architectureScenarios).size, feature.architectureScenarios.length, feature.id)
    for (const code of feature.architectureScenarios) originalScenarios.add(code)
    additionalScenarios.push(...feature.additionalScenarios)
    for (const code of [...feature.architectureScenarios, ...feature.additionalScenarios]) {
      assert.match(doc, new RegExp('\\b' + code + '\\b'))
    }
  }
  assert.equal(originalScenarios.size, 146)
  assert.equal(additionalScenarios.length, 53)
  assert.deepEqual(sorted([...originalScenarios, ...additionalScenarios]), sorted(expectedScenarios))
})

test('用例和功能说明保留 58 项诊断检查与 12 个核心旅程的对应关系', () => {
  assert.deepEqual(journeyContract.map(journey => journey.id), identifiers('', 12))
  assert.ok(journeyContract.every(journey => journey.checkpoints.length === 1))
  const journeyIds = new Set(journeyContract.map(journey => journey.id))
  const seenCheckpoints = new Set()
  const scenarioCheckpoints = new Map()
  for (const scenario of inventory.scenarios) {
    const keys = scenario.checkpointLinks.map(link => checkpointKey(link.journeyId, link.checkpointId))
    assert.ok(keys.length, scenario.id)
    assert.equal(new Set(keys).size, keys.length, scenario.id)
    for (const key of keys) {
      const [journeyId, id] = key.split('/')
      assert.ok(journeyIds.has(journeyId) && /^[a-z][a-z0-9-]+$/.test(id), scenario.id + '/' + key)
      seenCheckpoints.add(key)
    }
    scenarioCheckpoints.set(scenario.id, keys)
  }
  assert.equal(seenCheckpoints.size, 58)

  for (const feature of inventory.features) {
    const doc = readText('./' + feature.file)
    const ids = [...feature.architectureScenarios, ...feature.additionalScenarios]
    const expected = new Set(ids.flatMap(id => scenarioCheckpoints.get(id)))
    const actual = [...doc.matchAll(/^- \*\*(\d{2})\*\* (.+)$/gm)].flatMap(row =>
      [...row[2].matchAll(/`([a-z-]+)`/g)].map(item => checkpointKey(row[1], item[1])),
    )
    assert.deepEqual(sorted(actual), sorted(expected), feature.id)
  }
})
