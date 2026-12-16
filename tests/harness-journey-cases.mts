import { journeyAgentId } from './journey-contract.mts'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'

type PlatformCall = (method: string, payload?: unknown) => Promise<any>
type CaseEntry = { id: string; title: string; scene: string; tier: 'fast' | 'full'; has_input: boolean }
type CaseDocument = Omit<CaseEntry, 'has_input'> & { inputs: string[]; expected_behavior: string }

const agentId = journeyAgentId
const evaluationPath = `agents/${agentId}/evaluation.md`

export async function readJourneyEvaluation({ platform, sourceId }: { platform: PlatformCall; sourceId: string }) {
  assert.equal(sourceId, `business:${agentId}`, '04 用例须来自 03 交接的 Mock 工作树')
  const [list, asset] = await Promise.all([
    platform('agents/cases/list', { agent_id: agentId, experiment_id: sourceId }),
    platform('agents/edit/read', { source_id: sourceId, path: 'evaluation.md' }),
  ])
  assert.equal(asset.path, evaluationPath)
  assert.equal(asset.kind, 'text')
  assert.equal(asset.editable, true)
  assert.equal(list.path, evaluationPath)
  assert.equal(list.sha256, asset.sha256, '用例目录与资产回读的摘要不同')
  const sha256 = createHash('sha256').update(asset.content, 'utf8').digest('hex')
  assert.equal(asset.sha256, sha256, '用例文件实际字节与摘要不同')

  const cases: CaseEntry[] = list.cases
  assert.ok(Array.isArray(cases) && cases.length > 0, '04 缺少原有业务评测目录')
  assert.ok(cases.every(item => typeof item.id === 'string' && item.id && typeof item.title === 'string' && item.title
    && typeof item.scene === 'string' && item.scene && ['fast', 'full'].includes(item.tier) && item.has_input === true),
  '用例目录包含缺少编号、场景、档位或输入的条目')
  const caseIds = cases.map(item => item.id)
  assert.equal(new Set(caseIds).size, cases.length, '当前用例目录有重复编号')
  const fastCases = cases.filter(item => item.tier === 'fast')
  assert.ok(fastCases.length, '04 当前评测目录缺少快评用例')

  const { id, title, scene } = fastCases[0]
  const readback = await platform('agents/cases/read', { experiment_id: sourceId, case_id: id })
  assert.equal(readback.path, evaluationPath)
  assert.equal(readback.sha256, sha256, '参考用例与当前目录不是同一文件版本，摘要不同')
  const referenceCase: CaseDocument = readback.case
  assert.ok(referenceCase?.id === id && referenceCase.title === title && referenceCase.scene === scene && referenceCase.tier === 'fast'
    && Array.isArray(referenceCase.inputs) && referenceCase.inputs.length && referenceCase.inputs.every(input => typeof input === 'string' && input.trim())
    && typeof referenceCase.expected_behavior === 'string' && referenceCase.expected_behavior.trim(),
  '参考用例的编号、档位、输入或预期与当前目录不一致')

  return {
    evaluation: { sourceId, path: evaluationPath, sha256, caseIds, selection: 'fast' as const,
      fastCaseIds: fastCases.map(item => item.id), referenceCase },
    coverage: {
      capabilities: [{ id: 'asset-detail-read', name: '按已知资产编号读取详情', scenario: '固定资产 9106 的单轮只读详情查询',
        acceptance: '通过独立 Mock 回执核对资产编号和主机名；一次只读调用且无状态变化。', caseIds: [] }],
      applicableCaseIds: [],
      pendingAssessmentCaseIds: caseIds,
      validationScope: '03 只接入本地 Mock 资产详情，当前快评用例的其他依赖和复核条件需独立核对。',
    },
  }
}
