/**
 * 插话(挂 /api/pr/chat/steer,设备令牌):PR 正在回复时补一句,让它马上看到。
 * 那一轮已经答完就回 409,页面把这句当下一条发。
 */
import { Hono } from 'hono'

import { steerChat } from '@/lib/pr/steering'
import { withPrChatAuth } from '@/middleware/auth'

const chatSteer = new Hono()

chatSteer.post('/', withPrChatAuth, async c => {
  const body = (await c.req.json().catch(() => null)) as { turnId?: unknown; message?: unknown } | null
  const turnId = typeof body?.turnId === 'string' ? body.turnId : ''
  const message = typeof body?.message === 'string' ? body.message.trim() : ''
  if (!turnId || !message) return c.json({ error: 'turnId and message are required' }, 400)
  if (!(await steerChat(turnId, message))) return c.json({ error: '这轮已经答完了' }, 409)
  return c.json({ ok: true })
})

export default chatSteer
