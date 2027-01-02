import assert from 'node:assert/strict'
import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { repositorySnapshot } from './hep-lab-repos.mts'
import { candidateRepositoryPaths } from './release-directory-evidence.mts'
import { nativeManagementApprovalStep, nativeManagementToolsStep, resilienceSchemaVersion, scenarioIds, targetFor } from '../harness-engineering-platform/tests/support/resilience-contract.mts'

export const releaseResilienceReport = 'evidence/platform-resilience.json'

type ResilienceSource = { path: string; commit: string; tree?: string }
export type ResilienceSources = Readonly<Record<string, ResilienceSource>>
const sourceId = /^[a-f0-9]{40}$/u

export type Resilience = {
  status: 'verified' | 'required' | 'risk-accepted'
  commit: string
  reason?: string
  report?: string
  sha256?: string
  sourceReceiptSha256?: string
}

export const resilienceSourcePath = (report: string) => report + '.source.json'

export function readResilienceFile(path: string) {
  const info = lstatSync(path, { throwIfNoEntry: false })
  assert.ok(info?.isFile() && realpathSync(path) === path && (info.mode & 0o022) === 0,
    `韧性验收原件须为其他用户不可写的普通文件：${path}`)
  return readFileSync(path)
}

export function captureResilienceSources(root: string, expected?: ResilienceSources) {
  const sources = Object.fromEntries(Object.entries(repositorySnapshot(root, true)).map(([key, { path, commit, tree }]) => {
    if (expected) assert.ok(expected[key]?.path === path && expected[key]?.commit === commit
      && (expected[key]?.tree === undefined || expected[key]?.tree === tree), `韧性验收来源与冻结候选不符：${key}`)
    return [key, { path, commit, tree }]
  }))
  candidateRepositoryPaths(sources, 3, true)
  return sources
}

export function verifyResilienceSourceReceipt(bytes: Buffer, sources: ResilienceSources, runtimeImage: string, reportSha256: string) {
  candidateRepositoryPaths(sources, 3, true)
  const receipt = JSON.parse(bytes.toString('utf8'))
  assert.equal(receipt?.schemaVersion, 1, '七仓韧性来源回执版本无效')
  assert.equal(receipt.reportSha256, reportSha256, '七仓韧性来源回执与报告摘要不一致')
  assert.equal(receipt.runtimeImage, runtimeImage, '七仓韧性来源回执与候选 Runtime 不一致')
  assert.deepEqual(Object.keys(receipt.sources ?? {}).sort(), Object.keys(sources).sort(), '七仓韧性来源回执的仓库集合不一致')
  for (const [key, source] of Object.entries(sources)) {
    const actual = receipt.sources[key]
    assert.ok(actual?.path === source.path && actual.commit === source.commit && typeof source.tree === 'string' && sourceId.test(source.tree)
      && actual.tree === source.tree, `七仓韧性来源与候选不一致：${key}`)
  }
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
  return stageIssue(report.stages, Boolean(runtimeImage), !historical) ?? recoveryIssue(
    passed.find((row: any) => row.id === 'supervisor-restart'),
    report.stages.find((stage: any) => stage.name === 'supervisor-restart').steps,
  )
}

function stageIssue(stages: any[], hasImage: boolean, requireNativeTools: boolean) {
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
  if (requireNativeTools) {
    const steps = stages.find(stage => stage.name === 'model-429').steps
    const tools = steps.findIndex((point: { step?: string } | null) => point?.step === nativeManagementToolsStep)
    if (tools < 1 || !/^native-sandbox-(?:bwrap-full|landlock-(?:full|partial))$/u.test(steps[tools - 1]?.step ?? '')) {
      return '缺少原生管理工具、终端或沙箱后端和等级的实测记录'
    }
    if (steps[tools - 2]?.step !== nativeManagementApprovalStep) return '缺少管理会话原生审批的实测记录'
  }
}

function recoveryIssue(recovery: { recoveryMs: number; healthRecoveryMs: number },
  steps: { step: string; atMs: number; elapsedMs?: number }[]) {
  if (!Number.isSafeInteger(recovery.recoveryMs) || recovery.recoveryMs < 0 ||
    !Number.isSafeInteger(recovery.healthRecoveryMs) || recovery.healthRecoveryMs < recovery.recoveryMs) {
    return '未证实平台进程恢复及 HTTP 就绪'
  }
  const names = ['sigkill', 'process-recovered', 'http-recovered']
  const checkpoints = steps.filter(point => point && names.includes(point.step))
  if (checkpoints.length !== names.length ||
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
