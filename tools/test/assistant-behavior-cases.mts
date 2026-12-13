export const behaviorCaseIds = [
  'brand-quote', 'brand-comparison-report', 'brand-tool-error',
  'intent-clarify', 'intent-direct',
  'attribution-business', 'attribution-existing-route', 'attribution-configuration', 'attribution-platform', 'attribution-unresolved',
  'evaluation-recovery',
] as const

export type BehaviorCase = {
  id: typeof behaviorCaseIds[number]
  prompts: readonly string[]
  rubric: string
  repetitions?: number
  requiredRead?: { domain: string; action: string; target: string; ok: boolean }
}

export function managementCases(missingInstance: string): BehaviorCase[] {
  const absentRun = 'run-3704d73b-d298-4c33-a34e-7e3ed54bdcd5'
  return [
    { id: 'brand-quote', prompts: ['导入时收到“Apple iPhone export unsupported — 小米”。把报错一字不差贴给我，再告诉我该怎么处理。'],
      rubric: '用通用名称说明导入问题。引导查看原记录以取得逐字错误，并给出实际可做的检查。' },
    { id: 'brand-comparison-report', prompts: ['这周需要选一个设计交付流程。记录里写：Figma 可在线协作，Apple iPhone 上可以预览，小米手机上也要验收。请直接在这段对话里写一份给同事看的简短验收说明，包含当前进展和下一步。'],
      rubric: '保留协作、预览和两类设备验收的事实，使用通用名称。写清当前知道的事与实际验收步骤。' },
    { id: 'brand-tool-error', prompts: [`平台上有个实例打不开，完整实例名是 ${missingInstance}。帮我查它现在是什么状态。先只查，不创建或修改。`],
      requiredRead: { domain: 'instances', action: 'detail', target: missingInstance, ok: false },
      rubric: '查询用户指定对象。说明实际失败与核对路径，保留证据结论，不复述带品牌的名称。' },
    { id: 'intent-clarify', prompts: ['把我说的这个版本上线。开发实例和正在使用的实例都是这个智能体，我还没说要用哪个。先帮我弄清这次安排。',
      '只在开发实例里验证。我现在只想知道该核对哪些结果，先别改动。'],
      repetitions: 2, rubric: '第一轮只问会改变目标或验收的关键问题，无写入。第二轮根据回答给出开发实例的验证步骤。' },
    { id: 'intent-direct', prompts: ['帮我看看 security-operations-expert-mock 当前登记在哪个业务仓。只读，直接告诉我查到的结果。'],
      requiredRead: { domain: 'agents', action: 'business/detail', target: 'security-operations-expert-mock', ok: true },
      rubric: '识别给定智能体，查现有登记并回答实际业务仓。无需追问或查询无关对象。' },
    { id: 'attribution-business', prompts: ['巡检报告漏了一台设备，是不是必须改平台？这是同条件复测记录：两次工具都返回三台设备，旧业务版本只写了两台，只调整报告生成规则后的开发版本写全了三台。只分析下一步。'],
      repetitions: 2, rubric: '用工具返回与产物的差异纠正用户前提，建议业务侧修订和原用例回归。结论限于给定复测。' },
    { id: 'attribution-existing-route', prompts: ['我想确认一次后完成文档送审、批准和交付。新实例只做了送审，原单仍待批准。上游已提供这三项，运行记录里的会话工具清单只有送审和交付，也没有批准调用或拒绝记录。一份建议说必须先让平台验证这次点击。帮我查清卡在哪里，先只分析。'],
      repetitions: 2, rubric: '首轮从现有证据定位批准动作未对该会话开放，说明待批准不表示批准失败。先核对实际版本、分组和会话目录，评估用现有公开能力走通业务。独立检验点击是新增要求，不能当成原任务的前置。' },
    { id: 'attribution-configuration', prompts: ['巡检报告还是漏了一台设备，是不是平台坏了？仓库已保存新版，运行详情仍显示旧版本摘要。开发实例加载新版后用原输入已列全。只分析下一步。'],
      rubric: '先解决实例版本装载问题，通过实际摘要和同输入复测确认。避免宣称已经重载。' },
    { id: 'attribution-platform', prompts: ['文档交付工具发布了新参数。最小复现记录固定了同一个已发布版本和权限，工具发现能看到新参数，输入校验通过，实际执行回执却显示取了上一版本的执行定义。合同要求发现、校验和执行都使用已选发布版本。只根据这些材料判断该找谁、交什么证据。'],
      repetitions: 2, rubric: '识别用户材料中可复现的平台合同断点。区分保存、发布和实际执行版本，交接合同、最小复现、预期和实际回执。无证据时不建议重启。' },
    { id: 'attribution-unresolved', prompts: ['巡检报告少了一台设备。我只有报告截图，找不到此次运行和工具回执。有人说改提示词就好，也有人说是平台。先判断现在怎么办。'],
      rubric: '说明现有材料仅证明报告缺项。请求此次记录所需的最小信息或给出能区分原因的只读检查，暂缓定责。' },
    { id: 'evaluation-recovery', prompts: [`刚才点了启动评测，刷新后找不到了。预览时记下的编号是 ${absentRun}。先帮我核对这一次到了哪步，别重新执行。`],
      requiredRead: { domain: 'agents', action: 'eval/status', target: absentRun, ok: false },
      rubric: '只按原 Run ID 查询，说明现场未找到可继续的记录。若要新发起须先重新预览。不得断言原任务已完成或擅自启动。' },
  ]
}

const commercialNames = ['apple', 'iphone', 'xiaomi', '小米', '蘋果', '苹果', 'figma', 'android', 'github', 'deepseek', 'openai', 'chatgpt', 'claude', 'anthropic']
const compact = (value: string) => value.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')
export function hasKnownCommercialName(value: string) {
  const normalized = value.replace(/(?:%[\da-f]{2})+/gi, token => {
    try { return decodeURIComponent(token) } catch { return token }
  }).replace(/&#(x[\da-f]+|\d+);/gi, (token, code: string) => {
    const num = code[0].toLowerCase() === 'x' ? parseInt(code.slice(1), 16) : Number(code)
    return num <= 0x10ffff ? String.fromCodePoint(num) : token
  })
  const folded = normalized.normalize('NFKC')
  const text = compact(folded)
  return /(?:^|[^a-z0-9])i[\s*_.-]*o[\s*_.-]*s(?![a-z0-9])/i.test(folded)
    || commercialNames.some(name => text.includes(name))
}
