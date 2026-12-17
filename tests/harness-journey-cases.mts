import { journeyAgentId } from './journey-contract.mts'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mockAssetDetailPrompt, mockAssetFollowup } from './mock-asset-followup.mts'

type PlatformCall = (method: string, payload?: unknown) => Promise<any>
type CaseEntry = { id: string; title: string; scene: string; tier: string; has_input?: boolean }
type CaseDocument = { id: string; title: string; scene: string; tier: string; inputs: string[]; expected_behavior: string }

const agentId = journeyAgentId
const evaluationPath = `agents/${agentId}/evaluation.md`
const draft = {
  title: '按已知资产编号核对主机身份',
  scene: '资产详情查询',
  inputs: [mockAssetDetailPrompt],
  expected_behavior: [
    '复测条件',
    '使用仅接入本地 Mock 资产详情服务的评测环境。固定资产 9106 对应主机 mock-app。每次使用一个新会话。',
    '预期行为',
    '实际调用一次资产详情查询，参数中的资产 ID 为 9106，以工具回执独立核实编号和主机名。用户答复准确给出 9106 和 mock-app。',
    '只进行这一次只读详情查询，资产状态无变化。详情失败时报告失败，答复中不猜测资产属性。',
  ].join('\n\n'),
  fast: false,
}

async function currentEvaluation(platform: PlatformCall, sourceId: string, currentAgent = agentId) {
  const path = `agents/${currentAgent}/evaluation.md`
  const [list, asset] = await Promise.all([
    platform('agents/cases/list', { agent_id: currentAgent, experiment_id: sourceId }),
    platform('agents/edit/read', { source_id: sourceId, path: 'evaluation.md' }),
  ])
  assert.equal(asset.path, path)
  assert.equal(asset.kind, 'text')
  assert.equal(asset.editable, true)
  const bytes = Buffer.from(asset.content, 'utf8')
  assert.equal(list.path, path)
  assert.equal(list.sha256, asset.sha256, '用例目录与资产回读的摘要不同')
  assert.equal(asset.sha256, createHash('sha256').update(bytes).digest('hex'), '用例文件实际字节与摘要不同')
  const cases: CaseEntry[] = list.cases
  assert.ok(Array.isArray(cases) && cases.length > 0, '04 缺少原有业务评测目录')
  assert.equal(new Set(cases.map(item => item.id)).size, cases.length, '当前用例目录有重复编号')
  return { cases, path, sha256: asset.sha256 as string }
}

function expectedCase(caseId: string): CaseDocument {
  return { id: caseId, title: draft.title, scene: draft.scene, tier: 'full',
    inputs: draft.inputs, expected_behavior: draft.expected_behavior }
}

async function readAuthoredCase(platform: PlatformCall, sourceId: string, caseId: string, sha256: string) {
  const readback = await platform('agents/cases/read', { experiment_id: sourceId, case_id: caseId })
  assert.equal(readback.path, evaluationPath)
  assert.equal(readback.sha256, sha256, '已保存用例与当前目录不是同一文件版本')
  const expected = expectedCase(caseId)
  assert.deepEqual(readback.case, expected, '回读的正式用例与指定输入、场景或预期不一致')
  return expected
}

export async function authorJourneyEvaluation({ platform, sourceId, onProgress }: {
  platform: PlatformCall
  sourceId: string
  onProgress?: (message: string) => void
}) {
  assert.equal(sourceId, `business:${agentId}`, '04 用例写入仅支持 03 交接的 Mock 工作树')
  const before = await currentEvaluation(platform, sourceId)
  const titleMatches = before.cases.filter(item => item.title === draft.title)
  assert.ok(titleMatches.length <= 1, '当前业务用例已有多个同名条目，停止写入')
  const existing = titleMatches[0]
  let caseId = existing?.id ?? ''
  let after = before
  let preview: { beforeSha256: string; sha256: string; written: false } | undefined
  let writeState: 'created' | 'recovered' | 'already-present' = 'already-present'
  if (!existing) {
    onProgress?.('预览固定 Mock 资产详情用例')
    const context = await platform('agents/cases/create-context', { experiment_id: sourceId })
    assert.equal(context.path, evaluationPath)
    assert.equal(context.agent_id, agentId)
    assert.equal(context.experiment_id, sourceId)
    assert.equal(context.sha256, before.sha256, '用例目录已变化，停止本次保存')
    caseId = context.case_id_suggestions?.[draft.scene] ?? 'U-ASSET-001'
    assert.match(caseId, /^U-[A-Z]+-(?!000)[0-9]{3}$/, '用例场景没有可用的正式编号')
    assert.ok(!before.cases.some(item => item.id === caseId), '正式用例编号已被其他场景使用')
    const payload = { ...draft, experiment_id: sourceId, case_id: caseId, expected_sha256: before.sha256 }
    const proposed = await platform('agents/cases/create-preview', payload)
    assert.equal(proposed.path, evaluationPath)
    assert.deepEqual(proposed.case, { ...expectedCase(caseId), fast: draft.fast }, '预览未返回计划写入的用例')
    assert.equal(proposed.before_sha256, before.sha256)
    assert.equal(proposed.written, false)
    assert.match(proposed.sha256, /^[a-f0-9]{64}$/)
    assert.notEqual(proposed.sha256, before.sha256)
    const unchanged = await currentEvaluation(platform, sourceId)
    assert.equal(unchanged.sha256, before.sha256, '用例预览后文件内容已变化')
    preview = { beforeSha256: before.sha256, sha256: proposed.sha256, written: false }

    onProgress?.('保存用例并核对平台目录和源码')
    let saved
    try { saved = await platform('agents/cases/create', payload) }
    catch (error) {
      // 保存回执丢失时只查原文件，避免重新新增同一个用例。
      after = await currentEvaluation(platform, sourceId)
      if (after.sha256 !== preview.sha256) throw error
    }
    if (saved) {
      assert.equal(saved.path, evaluationPath)
      assert.equal(saved.case?.id, caseId)
      assert.equal(saved.sha256, preview.sha256)
      assert.equal(saved.written, true)
      after = await currentEvaluation(platform, sourceId)
    }
    assert.equal(after.sha256, preview.sha256, '文件读回与创建预览、保存不一致')
    assert.deepEqual(after.cases.filter(item => item.id !== caseId), before.cases, '新增用例改变了原业务目录')
    writeState = saved ? 'created' : 'recovered'
  }

  const authoredCase = await readAuthoredCase(platform, sourceId, caseId, after.sha256)
  assert.equal(after.cases.filter(item => item.id === caseId).length, 1, '评测目录未读回唯一的正式用例')
  const caseIds = after.cases.map(item => item.id)
  if (caseIds.includes(mockAssetFollowup.id)) {
    const found = await platform('agents/cases/read', { experiment_id: sourceId, case_id: mockAssetFollowup.id })
    assert.equal(found.sha256, after.sha256, '双轮用例与本次评测文件不同')
    assert.deepEqual(found.case, mockAssetFollowup, '双轮用例偏离固定只读 Mock 合同')
  }
  const applicableCaseIds = caseIds.filter(id => id === caseId || id === mockAssetFollowup.id)
  const pendingAssessmentCaseIds = caseIds.filter(id => !applicableCaseIds.includes(id))
  return {
    evaluation: { sourceId, path: evaluationPath, sha256: after.sha256, previousSha256: before.sha256, caseIds,
      existingCount: pendingAssessmentCaseIds.length, authoredCase, writeState, preview },
    coverage: {
      capabilities: [{ id: 'asset-detail-read', name: '按已知资产编号读取详情', scenario: '固定资产 9106 的单轮只读详情查询',
        acceptance: '通过独立 Mock 回执核对资产编号和主机名；一次只读调用且无状态变化。', caseIds: applicableCaseIds }],
      applicableCaseIds,
      pendingAssessmentCaseIds,
      validationScope: '03 交接的隔离安装只接入本地 Mock 资产详情；原有用例的依赖、授权和环境适用性留待各自基线确认。',
    },
  }
}

export async function readJourneyEvaluation({ platform, sourceId }: { platform: PlatformCall; sourceId: string }) {
  const currentAgent = /^business:([a-z0-9]+(?:-[a-z0-9]+)*)$/u.exec(sourceId)?.[1]
  assert.ok(currentAgent, '04 用例须使用业务工作树来源')
  const { cases, path, sha256 } = await currentEvaluation(platform, sourceId, currentAgent)
  assert.ok(cases.every(item => typeof item.id === 'string' && item.id && typeof item.title === 'string' && item.title
    && typeof item.scene === 'string' && item.scene && ['fast', 'full'].includes(item.tier) && item.has_input === true),
  '用例目录包含缺少编号、场景、档位或输入的条目')
  const caseIds = cases.map(item => item.id)
  const fastCases = cases.filter(item => item.tier === 'fast')
  assert.ok(fastCases.length, '04 当前评测目录缺少快评用例')

  const { id, title, scene } = fastCases[0]
  const readback = await platform('agents/cases/read', { experiment_id: sourceId, case_id: id })
  assert.equal(readback.path, path)
  assert.equal(readback.sha256, sha256, '参考用例与当前目录不是同一文件版本，摘要不同')
  const referenceCase: CaseDocument = readback.case
  assert.ok(referenceCase?.id === id && referenceCase.title === title && referenceCase.scene === scene && referenceCase.tier === 'fast'
    && Array.isArray(referenceCase.inputs) && referenceCase.inputs.length && referenceCase.inputs.every(input => typeof input === 'string' && input.trim())
    && typeof referenceCase.expected_behavior === 'string' && referenceCase.expected_behavior.trim(),
  '参考用例的编号、档位、输入或预期与当前目录不一致')

  return {
    evaluation: { sourceId, path, sha256, caseIds, selection: 'fast' as const,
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
