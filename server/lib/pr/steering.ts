/**
 * 插话:PR 还在回复时他又补一句,让正在进行的这一轮马上看到,不用等答完。
 *
 * 每轮对话开一个收件箱,模型循环边跑边收:
 * - 模型正在想、正在写 → 停笔,带上这句重新答。
 *   Reason: 引擎自带的 steer 要等这一段写完才送到。普通聊天不查数据,只有一段,
 *   等于全写完再重写一遍,比排队还慢。
 * - 正在查数据 → 不打断,查完和结果一起给它看(这时用引擎自带的 steer)。
 * 初稿写完就不再收,调用方让这句留在排队里,接着当下一条发。
 */
import type { AgentSession } from '@earendil-works/pi-coding-agent'

import { getActivitiesDb } from '@/lib/db/client'
import { conversationMessages } from '@/lib/db/schema'
import { generateId } from '@/lib/utils'

export interface SteerMessage {
  id: string
  text: string
}

export class SteerInbox {
  readonly messages: SteerMessage[] = []
  private closed = false
  private listener: ((message: SteerMessage) => void) | null = null

  /** 收下返回 true;这一轮已经答完返回 false。 */
  push(message: SteerMessage): boolean {
    if (this.closed) return false
    this.messages.push(message)
    this.listener?.(message)
    return true
  }

  follow(listener: (message: SteerMessage) => void): () => void {
    this.listener = listener
    return () => { this.listener = null }
  }

  close() {
    this.closed = true
  }
}

// ── 正在进行的几轮 ──
// 页面自己给每次发送起编号(turnId)。Reason: 新对话在答完之前,页面还不知道会话 id。

interface OpenTurn {
  inbox: SteerInbox
  threadId: string
  runId: string
}

const openTurns = new Map<string, OpenTurn>()

export function openSteering(turnId: string | null | undefined, threadId: string, runId: string): SteerInbox {
  const inbox = new SteerInbox()
  if (turnId) openTurns.set(turnId, { inbox, threadId, runId })
  return inbox
}

export function closeSteering(turnId: string | null | undefined) {
  if (!turnId) return
  openTurns.get(turnId)?.inbox.close()
  openTurns.delete(turnId)
}

/** 往正在进行的一轮里插一句;那轮已经答完(或服务重启过)返回 false。 */
export async function steerChat(turnId: string, text: string): Promise<boolean> {
  const turn = openTurns.get(turnId)
  const message = { id: generateId('msg'), text }
  if (!turn?.inbox.push(message)) return false
  const db = await getActivitiesDb()
  await db.insert(conversationMessages).values({
    id: message.id, threadId: turn.threadId, runId: turn.runId, role: 'user', content: text, createdAt: new Date(),
  })
  return true
}

// ── 给模型看的写法 ──

/** 还没开始答就补的,或评审重写时:直接并进他那条消息。 */
export function withSteer<T extends { role: string; content: string }>(turns: T[], messages: readonly SteerMessage[]): T[] {
  const last = turns.at(-1)
  if (!messages.length || last?.role !== 'user') return turns
  return [...turns.slice(0, -1), { ...last, content: [last.content, ...messages.map(({ text }) => `（他紧接着又补了一句）\n${text}`)].join('\n\n') }]
}

const midway = (text: string) => `<context>
（他在你回答到一半时又补了下面这句。你刚才写的那部分已经作废，他看不到：把他前面那条和这句合起来，重新给一份完整的回答，别提「重新回答」这回事。）
</context>

${text}`

// ── 接进模型循环 ──

interface Hooks {
  /** 发给模型之前先登记(model-visible means logged)。 */
  register: (text: string) => Promise<void>
  /** 停笔重答之前:清掉上一段留下的半截正文和报错。 */
  onRestart: () => void
}

/**
 * 跑完一轮,中途插的话都处理掉才返回,返回时收件箱已关。
 *
 * @param seen 已经并进开头那条消息的条数,不再重复给。
 */
export async function runWithSteer(session: AgentSession, inbox: SteerInbox, seen: number, start: () => Promise<void>, hooks: Hooks) {
  /** 等当前这段停下来再发的 */
  const waiting: string[] = []
  let querying = false
  let handling = 0
  let handled: Promise<void> = Promise.resolve()

  const stopWatching = session.subscribe(event => {
    if (event.type === 'tool_execution_start') querying = true
    else if (event.type === 'turn_end') querying = false
  })
  const receive = ({ text }: SteerMessage) => {
    handling += 1
    handled = handled.then(async () => {
      const note = midway(text)
      await hooks.register(note)
      if (querying) {
        await session.steer(note)
      } else {
        waiting.push(note)
        // 不等它:停下来之后 start() 那边自己会返回
        if (session.isStreaming) void session.abort()
      }
    }).catch(error => console.warn('[pr-steer] 插话没送到:', (error as Error).message)).finally(() => { handling -= 1 })
  }
  inbox.messages.slice(seen).forEach(receive)
  const unfollow = inbox.follow(receive)

  try {
    await start()
    for (;;) {
      if (handling) {
        await handled
      } else if (waiting.length) {
        hooks.onRestart()
        await session.prompt(waiting.splice(0).join('\n\n'))
      } else {
        // 这一判断和关箱之间没有等待,不会有话卡在中间
        inbox.close()
        return
      }
    }
  } finally {
    unfollow()
    stopWatching()
  }
}
