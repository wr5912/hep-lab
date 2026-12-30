import { resilienceSchemaVersion, scenarioIds, targetFor } from '../harness-engineering-platform/tests/support/resilience-contract.mts'

export const releaseResilienceReport = 'evidence/platform-resilience.json'

export type Resilience = {
  status: 'verified' | 'required' | 'risk-accepted'
  commit: string
  reason?: string
  report?: string
  sha256?: string
}

export function resilienceReportIssue(report: any, commit: string, runtimeImage?: string, historical = false) {
  const archived = historical && report?.schemaVersion === 1
  if (!archived && report?.schemaVersion !== resilienceSchemaVersion) return '报告版本无效'
  if (report.commit !== commit) return `报告提交与打包程序 ${commit} 不一致`
  if (runtimeImage && report.runtimeImage !== runtimeImage) return `韧性报告的 Runtime Image ID 与候选镜像 ${runtimeImage} 不一致`
  if (!archived && (report.mode !== 'full' || report.status !== 'passed' || report.error
    || typeof report.runId !== 'string' || !report.runId.trim())) return '仅允许单次完整通过的正式验收报告'
  if (report.dirty !== false || report.complete !== true || !Array.isArray(report.results)) return '报告须来自干净工作树并完整通过'
  const passed = report.results.filter((row: any) => row?.status === 'passed' && Number.isSafeInteger(row.passed) && row.passed > 0)
  const ids = new Set(passed.map((row: any) => row.id))
  if (report.results.length !== scenarioIds.length || !scenarioIds.every(id => ids.has(id))) return '报告须包含八个完整通过的故障场景'
  if (archived) return
  if (passed.some((row: any) => row.runId !== report.runId)) return '不得拼接不同运行的验收结果'
  return stageIssue(report.stages, Boolean(runtimeImage)) ?? recoveryIssue(
    passed.find((row: any) => row.id === 'supervisor-restart'),
    report.stages.find((stage: any) => stage.name === 'supervisor-restart').steps,
  )
}

function stageIssue(stages: any[], hasImage: boolean) {
  if (!Array.isArray(stages) || stages.some((stage: any) => stage?.status !== 'passed' || stage.error)) {
    return '存在失败、中断或尚未完成的阶段'
  }
  for (const name of ['source', ...(hasImage ? ['runtime-image'] : []), 'dsh', 'postgres-image', 'lfx', 'dependencies', 'build', ...scenarioIds, 'source-recheck']) {
    if (stages.filter((stage: any) => stage.name === name).length !== 1) return '缺失或重复的阶段 ' + name
  }
  for (const id of scenarioIds) {
    const rule = targetFor(id, false)
    if (rule.ownsResources) {
      const stage = stages.find((stage: any) => stage.name === id)
      if (!Array.isArray(stage.steps) || stage.steps.at(-1)?.step !== 'cleanup-complete') return '缺少清理完成记录 ' + id
    }
  }
}

function recoveryIssue(recovery: { recoveryMs: number; healthRecoveryMs: number },
  steps: { step: string; atMs: number; elapsedMs?: number }[]) {
  if (!Number.isSafeInteger(recovery.recoveryMs) || recovery.recoveryMs < 0 || recovery.recoveryMs > 5000 ||
    !Number.isSafeInteger(recovery.healthRecoveryMs) || recovery.healthRecoveryMs < recovery.recoveryMs) {
    return '未证实平台进程在五秒内恢复及 HTTP 就绪'
  }
  const names = ['sigkill', 'process-recovered', 'http-recovered']
  const checkpoints = steps.filter(point => point && names.includes(point.step))
  if (steps.some(point => point?.step === 'recovery-over-budget') ||
      checkpoints.length !== names.length ||
      checkpoints.some((point, index) => point.step !== names[index] || !Number.isSafeInteger(point.atMs) ||
        point.atMs < (checkpoints[index - 1]?.atMs ?? 0)) ||
      checkpoints[1]?.elapsedMs !== recovery.recoveryMs || checkpoints[2]?.elapsedMs !== recovery.healthRecoveryMs) {
    return '故障注入、进程恢复及 HTTP 就绪记录与结果不一致'
  }
  const [kill, , http] = checkpoints
  const cleanup = steps.at(-1)
  if (http!.atMs - kill!.atMs + 1 < recovery.healthRecoveryMs ||
      !Number.isSafeInteger(cleanup?.atMs) || cleanup!.atMs < http!.atMs) {
    return 'HTTP 恢复耗时与单调时钟或清理顺序不一致'
  }
}
