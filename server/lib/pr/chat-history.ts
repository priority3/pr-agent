/**
 * 会话历史 → 模型的多轮消息 + 本会话刚查过的工具结果(自 chat.ts 拆出,500 行红线)。
 */
import type { PrModelMessage } from './model'

/** 查过的结果多久内可以直接引用。 */
const PRIOR_CALL_TTL_MS = 30 * 60_000
/** 不复用的查询:身体数据他可能刚点了同步;搜索结果存的只是开头一截,而且他常会说「换个方式再搜」;路线图挂在当时那条回复上,再要就得重新挂。 */
const VOLATILE_TOOLS = new Set(['query_health_daily', 'sync_activities', 'web_search', 'show_route_map'])

interface HistoryRow {
  role: string
  content: string
  contextJson: string | null
  createdAt: Date
}

/**
 * 历史(按时间正序,不含本轮刚插入的那条)→ 原生多轮 turns:合并连续同角色(assistant 落库失败
 * 会产生连续 user)以满足接口的交替要求,首条必须是 user。
 *
 * Reason: 旧结果必须有时效。线上出过一次:11 月查赛事没查成,一个月后再问,模型看到
 * 「已查过,别重复查」就直接回答查不到,一次都没有重新查。
 */
export function buildChatHistory(rows: HistoryRow[], now = new Date()): { turns: PrModelMessage[]; priorToolCalls: string[] } {
  const turns: PrModelMessage[] = []
  const priorToolCalls: string[] = []
  for (const row of rows) {
    const role = row.role === 'assistant' ? ('assistant' as const) : ('user' as const)
    if (role === 'assistant' && row.contextJson && now.getTime() - row.createdAt.getTime() <= PRIOR_CALL_TTL_MS) {
      try {
        const context = JSON.parse(row.contextJson) as {
          toolCalls?: Array<{ name: string; input: unknown; resultPreview?: string }>
        }
        for (const call of context.toolCalls ?? []) {
          if (VOLATILE_TOOLS.has(call.name)) continue
          priorToolCalls.push(
            `- ${call.name}(${JSON.stringify(call.input)})${call.resultPreview ? ` → ${call.resultPreview}` : ''}`,
          )
        }
      } catch {
        /* 老消息无此结构,忽略 */
      }
    }
    const prev = turns[turns.length - 1]
    if (prev && prev.role === role) prev.content += `\n${row.content}`
    else turns.push({ role, content: row.content })
  }
  while (turns.length && turns[0].role === 'assistant') turns.shift()
  return { turns, priorToolCalls: priorToolCalls.slice(-4) }
}
