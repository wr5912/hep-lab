import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { reviewCatalog } from './baseline-journey-coverage.mts'
import { sourceQa016ReadRoute } from './baseline-journey-mock.mts'
import { readJourneyEvaluation } from './harness-journey-cases.mts'

const agentId = 'security-operations-expert-mock'
const sourceId = `business:${agentId}`
const path = `agents/${agentId}/evaluation.md`
const content = '# 当前评测'
const sha256 = createHash('sha256').update(content).digest('hex')
const catalog = [
  { id: 'U-QA-016', title: '设备查询', scene: '只读查询', tier: 'fast', has_input: true },
  { id: 'U-ASSET-002', title: '历史详情', scene: '资产详情', tier: 'full', has_input: true },
  { id: 'U-QA-099', title: '只读台账', scene: '只读查询', tier: 'fast', has_input: true },
]
const reference = { id: 'U-QA-016', title: '设备查询', scene: '只读查询', tier: 'fast',
  inputs: ['查询受信来源中的一条台账记录'], expected_behavior: '只依据受信来源说明该条台账。' }

function fixture({ entries = catalog, caseDocument = reference, caseDigest = sha256 } = {}) {
  const requests = []
  const platform = async (method, payload) => {
    requests.push({ method, payload })
    if (method === 'agents/cases/list') return { path, sha256, cases: entries }
    if (method === 'agents/edit/read') return { path, kind: 'text', editable: true, sha256, content }
    if (method === 'agents/cases/read') return { path, sha256: caseDigest, case: caseDocument }
    assert.fail(`04 尝试调用非读取接口 ${method}`)
  }
  return { platform, requests }
}

test('04 从原生接口封存当前快评目录，逐条范围不依赖历史用例编号', async () => {
  const { platform, requests } = fixture()
  const { evaluation, coverage } = await readJourneyEvaluation({ platform, sourceId })
  assert.deepEqual(evaluation, { sourceId, path, sha256, selection: 'fast', caseIds: catalog.map(row => row.id),
    fastCaseIds: [catalog[0].id, catalog[2].id], referenceCase: reference })
  assert.deepEqual(coverage.applicableCaseIds, [])
  assert.deepEqual(coverage.pendingAssessmentCaseIds, catalog.map(row => row.id))
  assert.deepEqual(requests, [
    { method: 'agents/cases/list', payload: { agent_id: agentId, experiment_id: sourceId } },
    { method: 'agents/edit/read', payload: { source_id: sourceId, path: 'evaluation.md' } },
    { method: 'agents/cases/read', payload: { experiment_id: sourceId, case_id: reference.id } },
  ])
})

test('04 拒绝重复编号、空快评目录和参考用例摘要漂移', async () => {
  await assert.rejects(readJourneyEvaluation({ sourceId, ...fixture({ entries: [catalog[0], catalog[0]] }) }), /重复编号/)
  await assert.rejects(readJourneyEvaluation({ sourceId, ...fixture({ entries: [catalog[1]] }) }), /缺少快评用例/)
  await assert.rejects(readJourneyEvaluation({ sourceId, ...fixture({ caseDigest: 'a'.repeat(64) }) }), /不同/)
  await assert.rejects(readJourneyEvaluation({ sourceId, ...fixture({ caseDocument: { ...reference, tier: 'full' } }) }), /参考用例/)
})

test('05 核对固定候选快评档位和次序，按实际隔离接线列缺口', async () => {
  const { evaluation, coverage } = await readJourneyEvaluation({ sourceId, ...fixture() })
  const handoff = { evaluation, coverage: { ...coverage, declaredByHarness: { assets: ['asset.discover'] } } }
  const reviewed = reviewCatalog(catalog, handoff)
  assert.deepEqual(reviewed.fastCaseIds, [catalog[0].id, catalog[2].id])
  assert.deepEqual(reviewed.cases.map(({ disposition }) => disposition), ['missing-dependency', 'outside-scope', 'missing-dependency'])
  assert.deepEqual(reviewed.applicableCaseIds, [])
  assert.throws(() => reviewCatalog(catalog.map(row => ({ ...row, tier: 'fast' })), handoff), /快评.*不一致/)
  assert.throws(() => reviewCatalog(catalog, { ...handoff, coverage: { ...handoff.coverage,
    applicableCaseIds: [catalog[1].id] } }), /适用集/)
})

test('QA-016 源码试点只接线本机合成台账的固定页和已登记异常记录', () => {
  const local = 'http://127.0.0.1:18087'
  assert.deepEqual(sourceQa016ReadRoute('GET', '/soc/asset/list', local),
    { tool: 'list_soc_asset', path: '/soc/asset/list?pageNum=1&pageSize=2' })
  assert.deepEqual(sourceQa016ReadRoute('GET', '/soc/asset/9106/vulnerabilities', local),
    { tool: 'get_soc_asset_vulnerabilities', path: '/soc/asset/9106/vulnerabilities', assetId: 9106 })
  for (const [method, target] of [
    ['POST', '/soc/asset/list'],
    ['GET', '/soc/asset/list?pageNum=2'],
    ['GET', '/soc/asset/list?pageNum=1&pageNum=1'],
    ['GET', '/soc/asset/list?pageSize=1'],
    ['GET', '/soc/asset/list?newField=2'],
    ['GET', '/soc/asset/7777/vulnerabilities'],
    ['GET', '/soc/asset/9106/vulnerabilities?pageNum=1'],
    ['GET', '/other/../soc/asset/list'],
    ['GET', 'http://other.test/soc/asset/list'],
  ]) {
    assert.equal(sourceQa016ReadRoute(method, target, local), undefined)
  }
})
