/** 会话与消息的读取、删除(自 chat.ts 拆出,那边只留一轮对话的编排)。 */
import { desc, eq } from 'drizzle-orm'

import { getActivitiesDb } from '@/lib/db/client'
import { conversationMessages, conversationThreads } from '@/lib/db/schema'

/**
 * Latest thread updated within `withinMs` (default 24h), else null.
 * Reason: WeChat has no per-message thread id; for this single-user companion we keep
 * a rolling conversation so multi-turn context carries across messages, but start fresh
 * after a long gap so an old topic doesn't bleed into a new one.
 */
export async function getRecentThreadId(withinMs = 24 * 60 * 60 * 1000): Promise<string | null> {
  const db = await getActivitiesDb()
  const [row] = await db
    .select()
    .from(conversationThreads)
    .orderBy(desc(conversationThreads.lastMessageAt))
    .limit(1)
  if (!row?.lastMessageAt) return null
  return Date.now() - row.lastMessageAt.getTime() <= withinMs ? row.id : null
}

export async function listConversationMessages(threadId: string, limit = 30) {
  const db = await getActivitiesDb()
  const rows = await db
    .select()
    .from(conversationMessages)
    .where(eq(conversationMessages.threadId, threadId))
    .orderBy(desc(conversationMessages.createdAt))
    .limit(limit)

  return rows.map(row => {
    let imageUrl: string | null = null
    let healthSync: { shortcut: string } | null = null
    let routeActivityIds: string[] = []
    let checkupId: string | null = null
    if (row.contextJson) {
      try {
        const ctx = JSON.parse(row.contextJson) as { imageUrl?: string; healthSync?: { shortcut?: string }; routeActivityIds?: unknown; checkupId?: string }
        if (typeof ctx.imageUrl === 'string') imageUrl = ctx.imageUrl
        if (typeof ctx.healthSync?.shortcut === 'string') healthSync = { shortcut: ctx.healthSync.shortcut }
        if (typeof ctx.checkupId === 'string') checkupId = ctx.checkupId
        if (Array.isArray(ctx.routeActivityIds)) routeActivityIds = ctx.routeActivityIds.filter(id => typeof id === 'string')
      } catch {
        /* ignore */
      }
    }
    return {
      id: row.id,
      threadId: row.threadId,
      role: row.role,
      content: row.content,
      imageUrl,
      healthSync,
      routeActivityIds,
      checkupId,
      createdAt: row.createdAt.toISOString(),
    }
  })
}

/** 列出会话(用于 H5 会话列表);按最近活动排序。 */
export async function listConversationThreads(limit = 50) {
  const db = await getActivitiesDb()
  const rows = await db
    .select()
    .from(conversationThreads)
    .orderBy(desc(conversationThreads.lastMessageAt))
    .limit(limit)
  return rows.map(row => ({
    id: row.id,
    title: row.title ?? 'PR 对话',
    summary: row.summary ?? null,
    lastMessageAt: row.lastMessageAt ? row.lastMessageAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
  }))
}

/** 删除一个会话及其消息(硬删,不依赖 FK 级联)。 */
export async function deleteConversationThread(id: string): Promise<boolean> {
  const db = await getActivitiesDb()
  const existing = await db.select({ id: conversationThreads.id }).from(conversationThreads).where(eq(conversationThreads.id, id)).limit(1)
  if (!existing[0]) return false
  await db.delete(conversationMessages).where(eq(conversationMessages.threadId, id))
  await db.delete(conversationThreads).where(eq(conversationThreads.id, id))
  return true
}
