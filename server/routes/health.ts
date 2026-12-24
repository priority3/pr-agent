/**
 * 健康域路由。
 * GET  /api/health         公开存活探针(P4 再挂 scheduler 引导,本阶段仅返回 ok)。
 * GET  /api/health/daily   最近每日健康指标(admin 会话)。
 * POST /api/health/daily   Apple 健康快捷指令上报入口(admin 会话 或 Bearer HEALTH_IMPORT_TOKEN / PR_ADMIN_TOKEN)。
 *
 * 移植自原仓 src/app/api/health/{route,daily/route}.ts;丢弃诊断用 connectivity(design 定弃)。
 */
import { Hono } from 'hono'

import { generateDailyReview } from '@/lib/pr/daily'
import { getLatestHealthDailyMetrics, upsertHealthDailyMetric } from '@/lib/pr/health'
import { parseHealthUpload } from '@/lib/pr/health-upload'
import { projectFriendProfile } from '@/lib/pr/memory'
import { withAuth, withHealthImportAuth } from '@/middleware/auth'

const health = new Hono()

// 公开存活探针。P0 骨架的等价物,scheduler 引导留到 P4。
health.get('/', c => c.json({ status: 'ok', service: 'pr-agent', ts: Date.now() }))

health.get('/daily', withAuth, async c => {
  const limitParam = Number(c.req.query('limit') ?? 14)
  const limit = Number.isFinite(limitParam) ? Math.min(Math.max(limitParam, 1), 30) : 14
  const metrics = await getLatestHealthDailyMetrics(limit)
  return c.json({ metrics })
})

// POST 接受 admin 会话、HEALTH_IMPORT_TOKEN(手机快捷指令)或 PR_ADMIN_TOKEN(后台手工补一天)。
health.post('/daily', withHealthImportAuth, async c => {
  let body: Record<string, unknown>
  try {
    body = await c.req.json()
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('not an object')
  } catch {
    console.warn('[health/daily] 请求体不是 JSON 对象')
    return c.json({ error: 'Invalid JSON body', message: '请求体不是 JSON，请把「请求体」设成 JSON。' }, 400)
  }

  // 字段与两种上报形状见 docs/ingest.md
  const upload = parseHealthUpload(body)
  if (!upload) {
    return c.json({ error: 'date must be a valid YYYY-MM-DD string', message: '日期格式认不出，可以不填，默认就是今天。' }, 400)
  }
  // 只记字段名不记读数:上报断了要能从日志看出断在哪,但健康数据不进日志
  console.log(
    `[health/daily] ${upload.metric.date} 收到=[${upload.received}] 没带=[${upload.missing}] 认不出=[${upload.unreadable}]${upload.sleepStale ? ' 睡眠过期' : ''}`,
  )
  // Reason: 空上报以前照样落一行空记录并回成功,上报端以为一切正常。现在明确告诉它没收到。
  if (!upload.received.length) return c.json({ error: 'no usable health reading', message: upload.message }, 422)

  const { date } = upload.metric
  const metric = await upsertHealthDailyMetric(upload.metric)

  // Reason: 画像投影是下游附加动作,失败不得让上报失败,否则上报端会重试并以为上传丢了。
  try {
    await projectFriendProfile()
  } catch (error) {
    console.warn('[health/daily] projectFriendProfile failed:', (error as Error).message)
  }

  // Reason: 新鲜健康数据落库即触发当日反思(绑定该记录日期),事件驱动而非固定 cron 时钟,
  // 用户真正醒来上报后几秒内 PR 就反思当天。非阻塞:不把上报端挂在 AI 调用上。
  void generateDailyReview({ date })
    .catch(error =>
      console.warn('[health/daily] daily reflection failed:', (error as Error).message),
    )

  return c.json({ message: upload.message, metricId: metric.id, metric })
})

export default health
