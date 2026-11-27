/**
 * Event Plane 存储层：append-only emit、纯函数派生、投影白名单、注入审计闸。
 *
 * 三条硬约束在这里变成可执行代码：
 * 1. append-only —— 只 INSERT，没有 UPDATE / DELETE 的事件改写接口；
 *    surface 三态靠「后续事件标记」，不回头改行。
 * 2. model-visible means logged —— 任何要进 LLM 上下文的文本必须先
 *    `emitModelVisible` 成功拿到 receipt，再由 `assertInjection` 校验 hash；
 *    没登记的内容拒绝注入（docs/test-cases.md 的 Trace 断言的硬校验版）。
 * 3. 图片绝不入 span —— payload 落库前扫一遍，base64 图片字节一律拒绝。
 */
import { createHash } from 'node:crypto'

import { and, asc, eq, gt, sql } from 'drizzle-orm'

import { getActivitiesDb } from '@/lib/db/client'
import { sessionEvents } from '@/lib/db/schema'
import { generateId } from '@/lib/utils'

import {
  CLIENT_PAYLOAD_FIELDS,
  CLIENT_VISIBLE_TYPES,
  DEFAULT_PRINCIPAL_ID,
  DEFAULT_TENANT_ID,
  type ClientView,
  type DerivedMessage,
  type EmitInput,
  type PrEvent,
  type PrEventType,
  type Seq,
  type Surface,
  type Visibility,
} from './types'

const MAX_SEQ_RETRIES = 4

/** 事件载荷里出现这些键、或超长 base64 串，视为图片/二进制泄漏，直接拒绝。 */
const BINARY_KEYS = /^(base64|imageData|imageBytes|dataUri|bytes)$/i
const BASE64_BLOB = /(?:data:image\/|^[A-Za-z0-9+/]{4096,}={0,2}$)/

function assertNoBinary(payload: Record<string, unknown>, path = 'payload') {
  for (const [key, value] of Object.entries(payload)) {
    if (BINARY_KEYS.test(key)) {
      throw new Error(`[events] 拒绝落库：${path}.${key} 是二进制/图片字段，隐私边界不允许入事件流`)
    }
    if (typeof value === 'string' && BASE64_BLOB.test(value)) {
      throw new Error(`[events] 拒绝落库：${path}.${key} 疑似 base64 图片字节`)
    }
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      assertNoBinary(value as Record<string, unknown>, `${path}.${key}`)
    }
  }
}

function toPrEvent(row: typeof sessionEvents.$inferSelect): PrEvent {
  let payload: Record<string, unknown> = {}
  try {
    payload = JSON.parse(row.payloadJson) as Record<string, unknown>
  } catch {
    /* 老数据/手改脏数据不应让读路径崩 */
  }
  return {
    id: row.id,
    tenantId: row.tenantId,
    principalId: row.principalId,
    sessionId: row.sessionId,
    runId: row.runId,
    seq: row.seq,
    type: row.type as PrEventType,
    surface: row.surface as Surface,
    visibility: row.visibility as Visibility,
    parentSeq: row.parentSeq,
    depth: row.depth,
    payload,
    createdAt: row.createdAt,
  }
}

/** 按幂等键查已有事件（定时任务 claim / 配置变更去重用）。 */
export async function findByDedupeKey(dedupeKey: string): Promise<PrEvent | null> {
  const db = await getActivitiesDb()
  const [row] = await db
    .select()
    .from(sessionEvents)
    .where(eq(sessionEvents.dedupeKey, dedupeKey))
    .limit(1)
  return row ? toPrEvent(row) : null
}

/**
 * 会话内 seq 串行化：单进程内同 session 的 emit 排队，避免 MAX(seq)+1 竞态；
 * 跨实例由 unique(session_id, seq) + 重试兜底（agent-server 化后仍然成立）。
 */
const sessionLocks = new Map<string, Promise<unknown>>()

async function withSessionLock<T>(sessionId: string, task: () => Promise<T>): Promise<T> {
  const previous = sessionLocks.get(sessionId) ?? Promise.resolve()
  const current = previous.catch(() => undefined).then(task)
  sessionLocks.set(sessionId, current)
  try {
    return await current
  } finally {
    if (sessionLocks.get(sessionId) === current) sessionLocks.delete(sessionId)
  }
}

async function insertWithSeq(input: Required<Pick<EmitInput, 'sessionId' | 'runId' | 'type'>> & EmitInput): Promise<PrEvent> {
  const db = await getActivitiesDb()
  const payload = input.payload ?? {}
  assertNoBinary(payload)

  for (let attempt = 0; attempt < MAX_SEQ_RETRIES; attempt++) {
    const [row] = await db
      .select({ max: sql<number>`coalesce(max(${sessionEvents.seq}), 0)` })
      .from(sessionEvents)
      .where(eq(sessionEvents.sessionId, input.sessionId))
    const seq = Number(row?.max ?? 0) + 1
    const id = generateId('evt')
    const values = {
      id,
      tenantId: input.tenantId ?? DEFAULT_TENANT_ID,
      principalId: input.principalId ?? DEFAULT_PRINCIPAL_ID,
      sessionId: input.sessionId,
      runId: input.runId,
      seq,
      type: input.type,
      surface: input.surface ?? 'current',
      visibility: input.visibility ?? 'client',
      parentSeq: input.parentSeq ?? null,
      depth: input.depth ?? 0,
      dedupeKey: input.dedupeKey ?? null,
      payloadJson: JSON.stringify(payload),
    }
    try {
      // 带 dedupeKey 时先查一次，避免靠异常做常规控制流
      if (input.dedupeKey) {
        const existing = await findByDedupeKey(input.dedupeKey)
        if (existing) return existing
      }
      await db.insert(sessionEvents).values(values)
      return {
        id,
        tenantId: values.tenantId,
        principalId: values.principalId,
        sessionId: values.sessionId,
        runId: values.runId,
        seq,
        type: input.type,
        surface: values.surface as Surface,
        visibility: values.visibility as Visibility,
        parentSeq: values.parentSeq,
        depth: values.depth,
        payload,
        createdAt: new Date(),
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const isUnique = message.includes('UNIQUE') || message.includes('constraint')
      // dedupeKey 冲突 = 另一个实例已经抢到这次 job：返回已有事件，由调用方判定未抢到。
      if (isUnique && input.dedupeKey) {
        const existing = await findByDedupeKey(input.dedupeKey)
        if (existing) return existing
      }
      // 其余唯一冲突 = 跨实例并发占了同一个 seq，重算一次
      if (isUnique) continue
      throw error
    }
  }
  throw new Error(`[events] 分配 seq 失败：${input.sessionId} 连续 ${MAX_SEQ_RETRIES} 次冲突`)
}

/**
 * 写一条事件。append-only：调用方拿回带 seq 的 PrEvent，可作后续事件的 parentSeq。
 * 写入失败会抛（模型可见内容的 emit 必须成功才能注入；纯审计事件可由调用方 catch）。
 */
export async function emit(input: EmitInput): Promise<PrEvent> {
  return withSessionLock(input.sessionId, () => insertWithSeq(input))
}

/** 读整个会话的事件流（按 seq 升序）。 */
export async function listEvents(sessionId: string, opts: { tenantId?: string } = {}): Promise<PrEvent[]> {
  const db = await getActivitiesDb()
  const rows = await db
    .select()
    .from(sessionEvents)
    .where(
      opts.tenantId
        ? and(eq(sessionEvents.sessionId, sessionId), eq(sessionEvents.tenantId, opts.tenantId))
        : eq(sessionEvents.sessionId, sessionId),
    )
    .orderBy(asc(sessionEvents.seq))
  return rows.map(toPrEvent)
}

/**
 * 增量补差：给 `afterSeq` 之后的所有事件。
 * 一期的 SSE 仍走原 ReadableStream；这个接口是三期 `Last-Event-ID` 补差的现成出口。
 */
export async function getEventsAfter(sessionId: string, afterSeq: Seq): Promise<PrEvent[]> {
  const db = await getActivitiesDb()
  const rows = await db
    .select()
    .from(sessionEvents)
    .where(and(eq(sessionEvents.sessionId, sessionId), gt(sessionEvents.seq, afterSeq)))
    .orderBy(asc(sessionEvents.seq))
  return rows.map(toPrEvent)
}

/**
 * deriveMessages：从事件流纯函数重建 LLM 上下文（审计 / 回放 / 换核 diff 契约）。
 *
 * - 当前运行时未把它接进 loop：chat.ts 直接拼 turns 交给 callPrModel，pi 读自己的
 *   Agent.state.messages；本函数只由 event-plane-smoke、事件序列 diff 与事故复盘消费。
 *   若提升为唯一真相源，需让其输出成为 pi session.prompt() 的唯一输入（见 events.md 第 10 节）。
 * - 默认 view='model'：只取 surface=current 的事件，正是模型当时看到的序列；
 *   shadowed / log_only 不进上下文，但行仍在表里，admin 视图可回放。
 * - view='admin'：把被遮蔽的原文也带上，用于事故复盘「模型当时看到了什么」。
 * - 纯函数：给定同一串事件永远得到同一串消息，事件流 diff 因此可作换核前后的行为契约。
 */
export function deriveMessages(
  events: PrEvent[],
  opts: { view?: ClientView | 'model'; includeShadowed?: boolean } = {},
): DerivedMessage[] {
  const view = opts.view ?? 'model'
  const includeShadowed = opts.includeShadowed ?? view === 'admin'
  const out: DerivedMessage[] = []
  for (const event of [...events].sort((a, b) => a.seq - b.seq)) {
    if (event.surface === 'log_only') continue
    if (event.surface === 'shadowed' && !includeShadowed) continue
    const p = event.payload
    switch (event.type) {
      case 'model.visible': {
        const text = typeof p.text === 'string' ? p.text : ''
        if (text) out.push({ role: 'user', content: text, seq: event.seq, originSeq: event.seq })
        break
      }
      case 'model.completed': {
        const text = typeof p.text === 'string' ? p.text : ''
        if (text) out.push({ role: 'assistant', content: text, seq: event.seq, originSeq: event.seq })
        break
      }
      case 'tool.called': {
        const name = typeof p.name === 'string' ? p.name : 'unknown'
        out.push({ role: 'tool', content: `调用 ${name}`, seq: event.seq, originSeq: event.seq })
        break
      }
      case 'tool.completed': {
        const name = typeof p.name === 'string' ? p.name : 'unknown'
        if (view === 'admin' && typeof p.result === 'string') {
          out.push({ role: 'tool', content: `${name} → ${p.result}`, seq: event.seq, originSeq: event.seq })
        }
        break
      }
      default:
        break
    }
  }
  return out
}

/** 查库 + 派生，供回放与事件流 diff 断言使用。 */
export async function deriveMessagesForSession(sessionId: string): Promise<DerivedMessage[]> {
  return deriveMessages(await listEvents(sessionId))
}

/**
 * clientProject：单一投影函数。客户端只能看到白名单类型的白名单字段；
 * model.visible（含健康数据/记忆/<context> 原文）与任何 admin 载荷永不出现在客户端视图。
 * 多租户下这是安全边界，不是便利功能。
 */
export function clientProject(
  event: PrEvent,
  view: ClientView = 'client',
): Record<string, unknown> | null {
  const base = {
    seq: event.seq,
    type: event.type,
    surface: event.surface,
    parentSeq: event.parentSeq,
    depth: event.depth,
    createdAt: event.createdAt.toISOString(),
  }
  if (view === 'admin') return { ...base, runId: event.runId, tenantId: event.tenantId, principalId: event.principalId, payload: event.payload }
  if (!CLIENT_VISIBLE_TYPES.has(event.type)) return null
  if (event.visibility === 'admin') return null

  const allow = CLIENT_PAYLOAD_FIELDS[event.type] ?? []
  const payload: Record<string, unknown> = {}
  for (const key of allow) {
    if (key in event.payload) payload[key] = event.payload[key]
  }
  return { ...base, payload }
}

/** 给 SSE / 管理后台用：一次投影整串事件。 */
export function projectEvents(events: PrEvent[], view: ClientView = 'client'): Record<string, unknown>[] {
  return events.map(event => clientProject(event, view)).filter((e): e is Record<string, unknown> => e !== null)
}

// ── 注入审计闸 ────────────────────────────────────────────────────────────

export interface InjectionReceipt {
  seq: Seq
  /** 每个上下文块的 sha256，按装配顺序。 */
  hashes: string[]
  /** 整段上下文文本的 sha256。 */
  textHash: string
}

export function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

/**
 * 把真正要进 LLM 上下文的文本登记为 `model.visible` 事件。
 * 必须 await 成功；返回 receipt 交给 `assertInjection` 在注入前校验。
 * visibility 固定 admin（原文只给审计视图，clientProject 不会投影出去）。
 */
export async function emitModelVisible(input: {
  sessionId: string
  runId: string
  text: string
  blockKeys?: string[]
  parentSeq?: Seq | null
  surface?: Surface
}): Promise<InjectionReceipt> {
  const hashes = (input.blockKeys ?? []).map(key => sha256(key))
  const textHash = sha256(input.text)
  const event = await emit({
    sessionId: input.sessionId,
    runId: input.runId,
    type: 'model.visible',
    surface: input.surface ?? 'current',
    visibility: 'admin',
    parentSeq: input.parentSeq ?? null,
    payload: {
      text: input.text,
      blockKeys: input.blockKeys ?? [],
      hashes,
      textHash,
      byteLength: Buffer.byteLength(input.text, 'utf8'),
    },
  })
  return { seq: event.seq, hashes, textHash }
}

/**
 * 注入前置审计闸：要发给模型的文本必须能在 receipt 里对上 hash。
 * 对不上说明有内容绕过了事件流，直接拒绝注入（而不是静默继续）。
 */
export function assertInjection(receipt: InjectionReceipt, text: string): void {
  if (!receipt || !receipt.textHash) throw new Error('[events] 缺少 model.visible receipt，拒绝注入')
  if (sha256(text) !== receipt.textHash) {
    throw new Error('[events] 注入文本与 model.visible 事件不一致，拒绝注入（model-visible means logged）')
  }
}

/** 事件序列契约：把一串事件压成可比对的类型序列（换核前后的 diff 基线）。 */
export function eventSignature(events: PrEvent[]): string {
  return events.map(e => `${e.seq}:${e.type}:${e.surface}`).join('|')
}
