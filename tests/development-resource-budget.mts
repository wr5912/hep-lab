import assert from 'node:assert/strict'
import type { openPrivatePlatform } from './configuration.mts'

type Platform = Awaited<ReturnType<typeof openPrivatePlatform>>['platform']
export type ResourceCount = { calls: number; tokens: number }
export type SupplementaryBaseline = {
  runId: string; caseIds: readonly string[]; source: string; sourceRef: string
  candidateSha256: string; evaluationCasesSha256: string
}
export type SupplementaryResources = ResourceCount & Pick<SupplementaryBaseline, 'runId' | 'caseIds'>
export type ResourceBudget = ResourceCount & { supplementaryRunIds?: string[] }

export function supplementaryBaselines<T extends Pick<SupplementaryBaseline, 'caseIds'>>(
  cases: readonly string[], originalCases: readonly string[], baselines: readonly T[],
) {
  return baselines.filter(run => run.caseIds.some(id => cases.includes(id) && !originalCases.includes(id)))
}

export function regressionBudgetForCases(cases: readonly string[], originalCases: readonly string[], original: ResourceCount,
  supplements: readonly SupplementaryResources[]): ResourceBudget {
  const additions = supplementaryBaselines(cases, originalCases, supplements)
  if (!additions.length) return original
  const base = cases.some(id => originalCases.includes(id)) ? original : { calls: 0, tokens: 0 }
  const totals = additions.reduce(({ calls, tokens }, run) => ({ calls: calls + run.calls, tokens: tokens + run.tokens }), base)
  assert.ok(Object.values(totals).every(Number.isSafeInteger), '已封存原版的合计资源用量超出可核验范围')
  return { ...totals, supplementaryRunIds: additions.map(run => run.runId) }
}

export async function readSupplementaryResources(platform: Platform, runs: readonly SupplementaryBaseline[]) {
  return Promise.all(runs.map(async run => {
    const status = await platform('agents/eval/status', { run_id: run.runId })
    assert.ok(status.run_id === run.runId && status.status === 'completed' && status.process_finished === true
      && status.cleanup_complete === true && status.frozen_inputs_available === true
      && status.source === run.source && status.source_ref === run.sourceRef && status.evaluation_source === 'current'
      && status.candidate_sha256 === run.candidateSha256 && status.evaluation_sha256 === run.evaluationCasesSha256,
    '补充基线的在线身份须与 06 封存回执一致')
    assert.deepEqual(status.cases, run.caseIds)
    const calls = status.actual_model_calls, tokens = status.token_usage?.total_tokens
    assert.ok(status.model_calls_complete === true && status.token_usage_complete === true
      && [calls, tokens].every(value => Number.isSafeInteger(value) && value > 0),
    '06 封存的补充基线缺少完整资源计量')
    return { ...run, calls: calls as number, tokens: tokens as number }
  }))
}
