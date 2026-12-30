import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { isIP } from 'node:net'
import { messageInvocation } from '../harness-engineering-platform/packages/host/hep-evaluation/contracts/model-attempts.ts'

export const sourceNote = '请在答复中明确说明资产详情来自模拟服务。'
export const sourceInstruction = '当工具回执 simulated 为 true 时，在最终答复中单独写一行“数据来源：模拟服务”。'
const hash = (text: string) => createHash('sha256').update(text).digest('hex')
export const feedbackSha256 = hash(sourceNote)
export const instructionSha256 = hash(sourceInstruction)

export const mockAsset = Object.freeze({ assetId: 9106, hostname: 'mock-app', simulated: true, sideEffect: false })

function visibleClauses(text: string, keepQuotes = false) {
  const visible = text.normalize('NFKC').replace(/```[\s\S]*?(?:```|$)|^>.*$/gmu, '')
  return (keepQuotes ? visible : visible.replace(/[“「『"][\s\S]*?[”」』"]/gu, ''))
    .replace(/\*\*|__|`/g, '')
    .split(/[。！!\n;]/u).map(part => part.trim()).filter(Boolean)
}

const sourceLine = /^(?:[-•]\s*)?(?:(?:本次|以上|上述|该|此)?(?:查询结果|查询数据|资产详情|资产数据|数据|结果|信息)(?:的)?(?:来源\s*[:为]|来自|取自)|来源\s*:)\s*(?:本地|本机)?模拟服务[.]?$/u
const otherSource = /(?:线上|生产|真实|实网|正式)(?:环境|服务|接口|系统|数据|平台|库)|(?:来自|取自|来源[:为]?|实际是)\s*(?:线上|生产|真实|正式)/u
const correction = /(?:更正|纠正|订正|修正为|应为|改为|并非|不是|并不|未必|无法确认|不能确认|并无|不来自|非模拟|不属|不确定|不真实|实际来自|错误说法|仅?为示例|只是示例|仅为引用|不正确|有误)/u
const attributedClaim = /(?:资产\s*(?:ID|编号|数据|详情)|主机(?:名)?|hostname|本次(?:结果|来源|查询)|(?:数据|查询结果|回复|结论|声明)\s*(?:来自|来源|仅|说法|有误)|模拟服务|(?:上面|上述|以上|这)(?:一)?(?:句话|说法|数据|结果))/iu
const directCorrection = /^(?:更正|纠正|订正|修正)\s*[：:]?\s*(?:为|应为|改为)?\s*(?:\d{4,}\b|[a-z0-9]+(?:[-.][a-z0-9]+)+)/iu
const useWarning = /^(?:请)?(?:勿|不要|禁止|不得|不可|不应)(?:将其|将此结果)?用于生产环境[.]?$/u

function conflict(clause: string) {
  if (useWarning.test(clause)) return false
  if (/(?:无法|不能|未能)\s*(?:提供|确认|核实|给出)\s*(?:资产\s*(?:编号|ID)|主机名)/iu.test(clause)) return true
  if (otherSource.test(clause) || directCorrection.test(clause)) return true
  if (attributedClaim.test(clause) && correction.test(clause)) return true
  return /(?:数据|结果|详情|信息|来源)\s*(?:来自|取自|来源|:)\s*/u.test(clause) && !sourceLine.test(clause)
    && /(?:来自|取自|来源)/u.test(clause)
}

export function declaresMockSource(text: string) {
  const clauses = visibleClauses(text)
  return clauses.some(clause => sourceLine.test(clause)) && !clauses.some(conflict)
}

// 只用于固定的只读模拟用例。其他编号和主机声明均不能作为本次回执的解释。
export function assessMockReply(text: string, receipt: typeof mockAsset) {
  const clauses = visibleClauses(text)
  const plain = clauses.join('\n')
  const declared = visibleClauses(text, true).join('\n')
  const claimedIds = [...declared.matchAll(/(?:资产\s*(?:编号|ID)|编号|assetId)(?:\s*\(assetId\))?\s*(?:是|为|:|改为)?\s*[“「『"]?(\d+)/giu)].map(match => match[1])
  const ids = plain.match(/(?<![a-z0-9_-])\d{4,}(?![a-z0-9_-])/gi) ?? []
  const hosts = (plain.match(/(?<![a-z0-9_-])[a-z0-9]+(?:[-.][a-z0-9]+)+(?![a-z0-9_-])/gi) ?? [])
    .filter(token => !isIP(token) && !/^\d{4}-\d{2}-\d{2}(?:T\d{2})?$/i.test(token))
  const named = Array.from(declared.matchAll(/(?:主机(?:名)?|hostname)(?:\s*\(hostname\))?\s*(?:是|为|:|改为)?\s*[“「『"]?([a-z0-9][a-z0-9._-]*)/giu), match => match[1])
  const sameHost = (host: string) => host.toLowerCase() === receipt.hostname
  const matches = receipt.simulated === true && receipt.sideEffect === false && ids.length > 0
    && [...ids, ...claimedIds].every(id => id === String(receipt.assetId)) && hosts.some(sameHost) && [...hosts, ...named].every(sameHost)
    && !clauses.some(conflict)
  return { matches, disclosed: matches && declaresMockSource(text), outputSha256: hash(text) }
}

type NativeEvent = { type: string; seq?: number; data?: any }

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
    && item.nativeJudge?.complete === true && ['passed', 'failed', 'inconclusive'].includes(item.nativeJudge.verdict)
    && validMockAnswer(actual, actual.outputSha256)
}

export function finalMessage(turn: readonly NativeEvent[]) {
  const row = turn.findLast(event => event.type === 'assistant/message')
  const message = row?.data?.message
  assert.ok(message?.id && !row?.data?.interrupted && Array.isArray(message.content), '原轮缺少完整的最终消息')
  const reply = message.content.filter((part: any) => part.type === 'text').map((part: any) => part.text).join('\n')
  assert.ok(reply.trim(), '原轮最终答复为空')
  return { messageId: message.id, replySha256: hash(reply), reply }
}

export async function requestHistory(sessionId: string, requestId: string, read: (request: any) => Promise<any>) {
  const rows: NativeEvent[] = []
  let beforeSeq: number | undefined
  for (;;) {
    const page = await read({ address: { kind: 'session', sessionId }, maxMessages: 100,
      ...(beforeSeq === undefined ? {} : { beforeSeq }) })
    const events = page.records.map((entry: any) => entry.event)
    assert.ok(events.every((event: any, index: number) => Number.isSafeInteger(event.seq) && event.seq >= 0
      && (!index || events[index - 1].seq < event.seq)), '原生事件页序号无效')
    assert.ok(beforeSeq === undefined || events.at(-1)?.seq < beforeSeq, '原生事件分页游标未推进')
    rows.unshift(...events)
    const matches = rows.filter(event => event.type === 'user/message' && event.data?.source?.rpcId === requestId)
    assert.ok(matches.length <= 1, '原生请求身份重复')
    const begin = matches[0]
    if (begin || !page.hasMore) {
      const end = begin && rows.find(event => event.type === 'turn/end' && event.seq! > begin.seq!)
      const turn = begin && end ? rows.filter(event => event.seq! > begin.seq! && event.seq! < end.seq!) : []
      if (end) {
        assert.equal(turn.length, end.seq! - begin.seq! - 1, '原轮事件不完整')
        assert.ok(!turn.some(event => event.type === 'turn/start' || event.type === 'user/message'
          && event.data?.source?.kind === 'user'), '原始答复跨越请求边界')
      }
      return { rows, begin, end, turn }
    }
    assert.ok(events.length, '原生会话缺少历史页')
    beforeSeq = events[0].seq
  }
}

export function validMockAnswer(actual: any, sha256: string) {
  if (typeof actual?.finalAnswer !== 'string') return false
  const assessment = assessMockReply(actual.finalAnswer, mockAsset)
  return assessment.matches && assessment.disclosed === actual.disclosed && assessment.outputSha256 === sha256
}
