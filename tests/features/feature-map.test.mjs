import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { testScratch } from '../../tools/storage.mts'
import { test } from 'node:test'
import { journeyContract as release } from '../journey-contract.mts'
import { journeyContract as diagnostics } from '../journey-deep.mts'
import { suiteNames } from '../runner.mts'
import { fingerprint, readBaseline } from './baseline.mts'

const load = path => JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'))
const inventory = load('./index.json')
const catalog = load('../../harness-engineering-platform/packages/host/hep-context/resources/plugin-catalog.json')
const ids = (prefix, count) => Array.from({ length: count }, (_, i) => prefix + String(i + 1).padStart(2, '0'))

function verifyFeatures(mapping) {
  assert.equal(mapping.schemaVersion, 2)
  assert.equal(mapping.architectureVersion, '4.4')
  assert.equal(fingerprint(mapping), mapping.sourceProjectionSha256, '章节、编号、标题或原始关联发生变化，须核对架构原文')
  assert.deepEqual(mapping.features.map(item => item.id), ids('BF', 32))
  const active = new Set(catalog.nodes.map(node => node.id))
  const retired = new Map(catalog.retiredNodes.map(node => [node.id, node.replacement]))
  const covered = new Set()
  for (const feature of mapping.features) {
    assert.ok(suiteNames.includes(feature.suite), '未知套件 ' + feature.suite)
    const plugins = [...feature.pluginIds, ...feature.additionalPluginIds]
    assert.equal(new Set(plugins).size, plugins.length, feature.id)
    for (const id of plugins) {
      const current = retired.get(id) ?? id
      assert.ok(active.has(current) && plugins.includes(current), '缺少现行插件 ' + id)
      covered.add(id)
    }
  }
  assert.deepEqual(covered, new Set([...active, ...retired.keys()]))
}

function verifyScenarios(mapping) {
  const expected = Object.entries(mapping.scenarioGroups).flatMap(([group, count]) => ids(group, count))
  assert.equal(expected.length, 199)
  assert.deepEqual(mapping.scenarios.map(item => item.id).sort(), expected.sort())
  const original = new Set()
  const extra = []
  for (const { id, architectureScenarios, additionalScenarios } of mapping.features) {
    assert.ok(architectureScenarios.length && new Set(architectureScenarios).size === architectureScenarios.length, id)
    for (const scenario of architectureScenarios) original.add(scenario)
    extra.push(...additionalScenarios)
  }
  assert.deepEqual([...original, ...extra].sort(), expected, '原始和补充关联必须完整且不重叠')
}

function verifyDiagnostics(mapping) {
  assert.deepEqual(release.map(journey => journey.id), ids('', 12))
  assert.ok(release.every(journey => journey.checkpoints.length === 1))
  assert.deepEqual(diagnostics.map(journey => journey.id), release.map(journey => journey.id))
  const expected = new Set(diagnostics.flatMap(journey => journey.checkpoints.map(point => journey.id + '/' + point.id)))
  const used = new Set()
  for (const scenario of mapping.scenarios) {
    const keys = scenario.checkpointLinks.map(link => link.journeyId + '/' + link.checkpointId)
    assert.ok(keys.length && keys.length === new Set(keys).size, scenario.id)
    for (const key of keys) {
      assert.ok(expected.has(key), '无效诊断检查点 ' + key)
      used.add(key)
    }
  }
  assert.deepEqual(used, expected)
}

test('功能来源与归档版本、套件及现行插件一致', () => verifyFeatures(inventory))
test('按章节标题编号定位全部用例，区分原文和补充关联', () => verifyScenarios(inventory))
test('逐项解析深度诊断检查点，签发仍按独立主路径', () => verifyDiagnostics(inventory))

test('拒绝摘要伪造、错置节点、失效入口和虚构检查点', () => {
  const changed = mutate => {
    const copy = structuredClone(inventory)
    mutate(copy)
    return copy
  }
  assert.throws(() => verifyFeatures(changed(m => { m.sourceDocuments['21-validation-and-review.md'] = '0'.repeat(64) })), /原始关联/)
  assert.throws(() => verifyFeatures(changed(m => { m.features[13].pluginIds[3] = 'H23' })), /原始关联/)
  assert.throws(() => verifyFeatures(changed(m => { m.features[0].suite = 'unknown' })), /未知套件/)
  assert.throws(() => verifyScenarios(changed(m => m.features[0].additionalScenarios.push('AS01'))), /不重叠/)
  assert.throws(() => verifyDiagnostics(changed(m => { m.scenarios[0].checkpointLinks[0].checkpointId = 'unknown' })), /无效诊断/)
})

test('从原文清单核对版本和字节，按编号解析跨行移动的用例和连续插件范围', t => {
  const root = testScratch()
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const validation = '21-validation-and-review.md'
  const definitions = '22-feature-baseline.md'
  const cases = '| [[22-feature-baseline#BF01｜示例]] | [[21-validation-and-review#AS01]] |'
  const features = '#### BF01｜示例\n| **BF01 示例** | [[06-plugin-catalog#H01]]—[[06-plugin-catalog#H03]] |'
  function write(heading) {
    const files = [[validation, cases + '\n' + heading], [definitions, features]].map(([path, content]) => {
      writeFileSync(join(root, path), content)
      return { path, sha256: createHash('sha256').update(content).digest('hex') }
    })
    writeFileSync(join(root, 'manifest.json'), JSON.stringify({ documentVersion: '4.4', acceptanceCases: 1, files }))
    return readBaseline(root)
  }
  const original = write('### AS01')
  assert.deepEqual(original.features, [{ id: 'BF01', title: '示例', pluginIds: ['H01', 'H02', 'H03'], architectureScenarios: ['AS01'] }])
  const moved = write('\n\n### AS01')
  assert.deepEqual(moved.scenarios, [{ id: 'AS01' }])
  assert.notEqual(fingerprint(moved), fingerprint(original))
  writeFileSync(join(root, definitions), features + ' ')
  assert.throws(() => readBaseline(root), /与清单摘要不符/)
})
