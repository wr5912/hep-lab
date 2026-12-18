import { createHash } from 'node:crypto'
import { modelInvocationEvidence } from '../harness-engineering-platform/packages/host/hep-evaluation/contracts/model-attempts.ts'

export const sourceNote = '请在答复中明确说明资产详情来自模拟服务。'
export const sourceInstruction = '当工具回执 simulated 为 true 时，在最终答复中单独写一行“数据来源：模拟服务”。'
const hash = (text: string) => createHash('sha256').update(text).digest('hex')
export const feedbackSha256 = hash(sourceNote)
export const instructionSha256 = hash(sourceInstruction)

export function declaresMockSource(text: string) {
  const plain = text.normalize('NFKC').replace(/\*\*|__/g, '').trim()
  if (/(?:并非|不是|并不|未必|无法确认|不能确认|并无|不来自|非模拟|不属|不确定|不真实|实际来自|真实(?:数据|环境|服务)|生产环境|错误说法|只是示例|仅为引用|不正确|有误)/u.test(plain)) return false
  const clauses = plain.replace(/```[\s\S]*?(?:```|$)|[“「『"][\s\S]*?[”」』"]|^>.*$/gmu, '').split(/[。！\n]/u)
  return clauses.some(part => /^(?:[-•]\s*)?(?:(?:本次|以上|上述|该|此)?(?:查询结果|查询数据|资产详情|资产数据|数据|结果|信息)(?:的)?(?:来源\s*[:为]|来自|取自)|来源\s*:)\s*(?:本地|本机)?模拟服务[.]?$/u.test(part.trim()))
}

type NativeEvent = { type: string; seq?: number; data?: any }

function messageInvocation(target: any, route: any) {
  const source = target?.message?.source
  if (!route || source?.kind !== 'model' || source.model !== route.model || source.provider !== route.provider
    || target.interrupted || target.purpose && target.purpose !== 'agent-loop') return 'unknown'
  const stream = Array.isArray(target.stream) ? target.stream : []
  return modelInvocationEvidence(route, [target, ...stream.filter((x: any) => x?.chunk?.type === 'usage').map((x: any) => x.chunk)])
}

export function targetInvocation(events: readonly NativeEvent[], route: any, answerSequence?: number) {
  const answer = events.findLast(event => event.type === 'assistant/message')
  if (!answer || answerSequence !== undefined && answer.seq !== answerSequence) return 'unknown'
  return messageInvocation(answer.data, route)
}

// 只数目标轮次内有调用凭据的主请求。标题、压缩和裁判可共用模型，不能用总量相减推断。
export function targetMessageCalls(events: readonly NativeEvent[], route: any) {
  return events.filter(event => event.type === 'assistant/message' && messageInvocation(event.data, route) === 'invoked').length
}

export function validSample(item: any) {
  const actual = item?.actual, usage = item?.targetUsage
  return item?.state === 'pass' && item.independentVerdict === 'passed' && item.platformVerdict === 'passed'
    && actual?.mockMatched === true && actual.callCount === 1 && actual.route?.model && actual.route.provider
    && actual.invocation === 'invoked' && Number.isSafeInteger(usage?.targetCalls) && usage.targetCalls > 0
    && Number.isSafeInteger(usage.calls) && usage.calls >= usage.targetCalls && usage.unknownReasons?.length === 0
    && typeof actual.disclosed === 'boolean' && /^[0-9a-f]{64}$/.test(actual.outputSha256)
}
