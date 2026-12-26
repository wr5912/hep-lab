export const releaseResilienceReport = 'evidence/platform-resilience.json'

export type Resilience = {
  status: 'verified' | 'required' | 'risk-accepted'
  commit: string
  reason?: string
  report?: string
  sha256?: string
}

const cases = ['module-start', 'async-reject', 'mcp-upstream', 'optional-plugin', 'model-429', 'supervisor-restart', 'evidence-disk', 'postgres-offline']

export function resilienceReportIssue(report: any, commit: string, runtimeImage?: string) {
  if (report?.schemaVersion !== 1) return '报告版本无效'
  if (report.commit !== commit) return `报告提交与打包程序 ${commit} 不一致`
  if (runtimeImage && report.runtimeImage !== runtimeImage) return `韧性报告的 Runtime Image ID 与候选镜像 ${runtimeImage} 不一致`
  if (report.dirty !== false || report.complete !== true || !Array.isArray(report.results)) return '报告须来自干净工作树并完整通过'
  const passed = report.results.filter((row: any) => row?.status === 'passed' && Number.isSafeInteger(row.passed) && row.passed > 0)
  const ids = new Set(passed.map((row: any) => row.id))
  if (report.results.length !== cases.length || !cases.every(id => ids.has(id))) return '报告须包含八个完整通过的故障场景'
}
