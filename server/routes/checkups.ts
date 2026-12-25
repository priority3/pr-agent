/**
 * 体检报告(挂 /api/pr/checkups,设备令牌)。
 *
 *   POST   /      传 PDF,读出指标并保存;原件不落盘
 *   GET    /      已有的报告(设置页列表)
 *   GET    /:id   一份的全部结果(聊天里的卡片)
 *   DELETE /:id   删掉,之后聊天不再参考
 */
import { Hono } from 'hono'

import { CheckupReadError } from '@/lib/pr/checkup-pdf'
import { deleteCheckup, getCheckup, importCheckup, listCheckups, toCheckupView } from '@/lib/pr/checkups'
import { withPrChatAuth } from '@/middleware/auth'

const checkups = new Hono()

const MAX_BYTES = 20 * 1024 * 1024

checkups.post('/', withPrChatAuth, async c => {
  const form = await c.req.parseBody().catch(() => null)
  const file = form?.file
  if (!(file instanceof File)) return c.json({ error: '缺少 file 字段' }, 400)
  if (file.size > MAX_BYTES) return c.json({ error: '文件太大(上限 20MB)' }, 400)
  const bytes = new Uint8Array(await file.arrayBuffer())
  // 看文件头,不看后缀和类型:有的手机选文件时类型是空的
  if (!new TextDecoder('latin1').decode(bytes.subarray(0, 1024)).includes('%PDF-')) return c.json({ error: '只支持 PDF' }, 400)
  try {
    return c.json(toCheckupView(await importCheckup(bytes)))
  } catch (error) {
    if (error instanceof CheckupReadError) return c.json({ error: error.message }, 422)
    throw error
  }
})

checkups.get('/', withPrChatAuth, async c => {
  const list = await listCheckups()
  return c.json({
    checkups: list.map(toCheckupView).map(({ id, date, total, unread, outOfRange }) => ({ id, date, total, unread, outOfRange: outOfRange.length })),
  })
})

checkups.get('/:id', withPrChatAuth, async c => {
  const checkup = await getCheckup(c.req.param('id'))
  return checkup ? c.json(toCheckupView(checkup)) : c.json({ error: '这份报告已删除' }, 404)
})

checkups.delete('/:id', withPrChatAuth, async c =>
  await deleteCheckup(c.req.param('id')) ? c.json({ deleted: true }) : c.json({ error: '这份报告已删除' }, 404))

export default checkups
