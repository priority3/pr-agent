/**
 * 冻结的事件序列契约（一期的验收基线）。
 *
 * 用户不接受「双 for 当基线」：实现会被换掉，分数基线随实现失效。
 * 事件流与实现无关 —— 不管 loop 是手写 for 还是 pi，同一条 case 都该产生
 * 同一串「装配了哪些块 → 调了哪些工具 → 回复 → 评审 → 是否重写 → 落库」。
 * 换核前后逐 case 比对事件序列 diff，比 123 条 eval 的最终通过率敏感得多，
 * 不用 LLM 裁判、不烧 token。
 */
import { PR_EVENT_TYPES, type PrEvent, type PrEventType } from '../../server/lib/events/types'

/** 主链路 chat 一次 run 应出现的事件（按首次出现顺序）。optional 允许不出现的分支。 */
export interface SequenceStep {
  type: PrEventType
  optional?: boolean
  /** 出现次数下限，缺省 1。 */
  atLeast?: number
}

export const CHAT_RUN_SEQUENCE: readonly SequenceStep[] = [
  { type: 'context.assembled' },
  { type: 'model.visible' },
  { type: 'tool.called', optional: true },
  { type: 'tool.completed', optional: true },
  { type: 'model.completed' },
  { type: 'evaluation.completed' },
  { type: 'model.completed', optional: true }, // 重写轮
  { type: 'evaluation.completed', optional: true },
  { type: 'output.persisted' },
]

export interface SequenceDiff {
  ok: boolean
  problems: string[]
  signature: string
}

/** 把事件压成可比对签名（seq 之外的实现差异不进签名）。 */
export function sequenceSignature(events: PrEvent[]): string {
  return events.map(e => `${e.type}:${e.surface}`).join('|')
}

/**
 * 校验一串事件是否符合契约：类型合法、seq 单调、必需步骤按序出现、次数达标。
 * 顺序用「首次出现位置递增」判定，允许工具轮/重写轮重复出现。
 */
export function assertEventSequence(
  events: PrEvent[],
  contract: readonly SequenceStep[] = CHAT_RUN_SEQUENCE,
): SequenceDiff {
  const problems: string[] = []
  const known = new Set<PrEventType>(PR_EVENT_TYPES)
  for (const event of events) {
    if (!known.has(event.type)) problems.push(`未知事件类型 ${event.type}@${event.seq}`)
  }
  for (let i = 1; i < events.length; i++) {
    if (events[i].seq <= events[i - 1].seq) problems.push(`seq 非单调: ${events[i - 1].seq} -> ${events[i].seq}`)
  }
  const counts = new Map<PrEventType, number>()
  for (const event of events) counts.set(event.type, (counts.get(event.type) ?? 0) + 1)

  // 游标推进式匹配：从上一命中之后找本次类型的下一次出现。
  // 用「首次出现位置」判顺序会让重写轮的第二条 model.completed 被误判成错位。
  let cursor = -1
  for (const step of contract) {
    const count = counts.get(step.type) ?? 0
    const needed = step.atLeast ?? 1
    if (count < needed) {
      if (!step.optional) problems.push(`缺少必需事件 ${step.type}（需 ${needed} 次，实际 ${count}）`)
      continue
    }
    let found = -1
    for (let i = cursor + 1; i < events.length; i++) {
      if (events[i].type === step.type) {
        found = i
        break
      }
    }
    if (found < 0) {
      // 类型存在但都在游标之前 = 顺序错位（例如落库跑在评审前面）
      if (!step.optional) problems.push(`${step.type} 顺序错位：未出现在上一步之后`)
      continue
    }
    cursor = found
  }
  return { ok: problems.length === 0, problems, signature: sequenceSignature(events) }
}

/**
 * 换核前后 diff：只比类型序列，不比 seq（会话历史长度不同）。
 * 返回第一处不一致的位置与两侧类型，便于精确归因到「第 3 步少了 query_weather」。
 */
export function diffEventSequences(
  before: PrEvent[],
  after: PrEvent[],
): { ok: boolean; at?: number; beforeType?: PrEventType; afterType?: PrEventType } {
  const a = before.map(e => e.type)
  const b = after.map(e => e.type)
  const n = Math.max(a.length, b.length)
  for (let i = 0; i < n; i++) {
    if (a[i] !== b[i]) return { ok: false, at: i, beforeType: a[i], afterType: b[i] }
  }
  return { ok: true }
}
