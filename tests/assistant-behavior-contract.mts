import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { behaviorCaseIds } from './assistant-behavior-cases.mts'
import { checkpointEvidence } from './journey-checks.mts'

export { behaviorCaseIds }
export { observedAssistantPrinciples } from './assistant-behavior-observation.mts'

export type BehaviorState = 'pass' | 'fail' | 'blocked' | 'inconclusive'
export type ManagementModel = { provider: string; model: string; reasoningEffort?: string }
export type AssistantIdentity = {
  workspaceId: string
  programRoot: string
  dataRoot: string
  managerHome: string
  principlesSha256: string
  model: ManagementModel
}
export const behaviorSkillNames = ['workspace-management', 'user-facing-output', 'harness-evolution', 'research-eval'] as const
const assistantReferences = {
  scenarioExamples: ['manager', '.agents/skills/user-facing-output/references/scenario-examples.md'],
  controlledImprovement: ['manager', 'docs/harness-research/controlled-improvement.md'],
  glossary: ['program', 'docs/项目术语表.md'],
} as const

export function assistantReferenceDigests(managerHome: string, programRoot: string): Record<string, string> {
  const roots = { manager: managerHome, program: programRoot }
  return Object.fromEntries(Object.entries(assistantReferences).map(([name, [root, path]]) => {
    const bytes = readFileSync(checkpointEvidence(roots[root], path))
    return [name, createHash('sha256').update(bytes).digest('hex')]
  }))
}

export function assistantPermissionDigest(dataRoot: string, mcpRevision: unknown, controlConfiguration: unknown): string {
  return createHash('sha256').update(readFileSync(checkpointEvidence(dataRoot, 'config/assistant-workspace.json')))
    .update(JSON.stringify([mcpRevision, controlConfiguration])).digest('hex')
}

const sha256 = /^[0-9a-f]{64}$/
export function verifyAssistantAttribution(report: any, expected: AssistantIdentity) {
  assert.equal(report.schemaVersion, 1, '管理助手验收报告版本无效')
  assert.equal(report.mode, 'candidate', '管理助手验收需要新版候选报告')
  assert.equal(report.state, 'pass', '管理助手候选尚未通过独立复核')
  for (const key of ['workspaceId', 'programRoot', 'dataRoot', 'managerHome', 'principlesSha256', 'model'] as const) {
    assert.deepEqual(report.identity[key], expected[key], `管理助手验收身份不一致：${key}`)
  }
  assert.match(report.identity.principlesSha256, sha256)
  assert.match(report.identity.profileSha256, sha256)
  for (const name of behaviorSkillNames) assert.match(report.identity.skillSha256?.[name] ?? '', sha256)
  for (const name of Object.keys(assistantReferences)) assert.match(report.identity.referenceSha256?.[name] ?? '', sha256)
  assert.ok(typeof report.review?.reviewer === 'string' && report.review.reviewer.trim(), '管理助手验收缺少独立复核人')
  assert.match(report.review.observationsSha256, sha256)
  assert.match(report.review.baselineSha256, sha256)
  assert.notEqual(report.review.observationsSha256, report.review.baselineSha256, '新旧版证据须分别冻结')
  assert.ok(Array.isArray(report.cases) && report.cases.length === behaviorCaseIds.length, '管理助手必验用例不完整')
  assert.deepEqual(report.cases.map((item: any) => item.id).toSorted(), [...behaviorCaseIds].toSorted())
  for (const item of report.cases) {
    assert.equal(item.state, 'pass', `管理助手用例未通过：${item.id}`)
    assert.ok(typeof item.reason === 'string' && item.reason.trim(), `管理助手用例缺少复核依据：${item.id}`)
  }
}
