/**
 * 健康上报接口回归测试(中文 / 英文手机、空上报、分次上报、鉴权)。
 * 用法:bun run scripts/test-health-upload.ts
 * 全程使用临时库,不读真实数据、不联网、不调模型。
 */
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

// 先覆盖环境再加载业务模块(它们在加载期就读 env)
const directory = await mkdtemp(path.join(tmpdir(), 'pr-health-test-'))
for (const key of Object.keys(process.env)) if (/^(ANTHROPIC|OPENAI|PR_|RUNPACEFLOW)/.test(key)) delete process.env[key]
Object.assign(process.env, { DATABASE_URL: `file:${directory}/test.db`, PR_PERSONA_LLM: 'off', HEALTH_IMPORT_TOKEN: 'test-token', PR_ADMIN_TOKEN: 'test-admin' })
delete process.env.DATABASE_AUTH_TOKEN

const { default: health } = await import('../server/routes/health')
const { parseHealthUpload, parseMoment, parseReading } = await import('../server/lib/pr/health-upload')
const { getActivitiesDb } = await import('../server/lib/db/client')
const { activityReviews, healthDailyMetrics } = await import('../server/lib/db/schema')
const { generateDailyReview } = await import('../server/lib/pr/daily')
const { shanghaiDate, shiftDate } = await import('../server/lib/pr/shanghai-time')

let checks = 0
async function check(name: string, fn: () => void | Promise<void>) {
  await fn()
  checks++
  console.log(`PASS ${name}`)
}

const post = async (body: unknown, authorization: string | null = 'Bearer test-token') => {
  const response = await health.request('/daily', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(authorization ? { authorization } : {}) },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })
  return { status: response.status, data: (await response.json()) as { message: string; metric: Record<string, unknown> } }
}

// 「昨晚」固定为今天 06:40 醒来;解析时把当前时刻注入为 07:10,测试不受运行时间影响
const today = shanghaiDate()
const yesterday = shiftDate(today, -1)
const morning = new Date(`${today}T07:10:00+08:00`)
const zhDay = (date: string) => date.replace(/(\d+)-0?(\d+)-0?(\d+)/, '$1年$2月$3日')
const ZH_TEXT = [
  `卧床|${zhDay(yesterday)} 22:50|${zhDay(yesterday)} 23:10|1200`,
  `核心睡眠|${zhDay(yesterday)} 23:10|${zhDay(today)} 03:10|4小时`,
  `深度睡眠|${zhDay(today)} 03:10|${zhDay(today)} 04:40|1:30:00`,
  `清醒|${zhDay(today)} 04:40|${zhDay(today)} 04:50|600`,
  `快速动眼睡眠|${zhDay(today)} 04:50|${zhDay(today)} 06:40|6600`,
].join('\n')

try {
  const db = await getActivitiesDb()

  await check('时间:中英文、12/24 小时制、带不带时区', () => {
    const expected = '2026-12-22T15:10:00.000Z'
    for (const text of [
      '2026-12-22T23:10:00+08:00', '2026-12-22T15:10:00Z', '2026-12-22 23:10:00 +0800', '2026年12月22日 23:10',
      '2026/12/22 下午11:10', '2026年12月22日 星期二 23:10', '2026/12/22 11:10 PM', 'Dec 22, 2026 at 11:10 PM', 'Dec 22, 2026 at 11:10\u202fPM',
    ]) assert.equal(parseMoment(text)?.toISOString(), expected, text)
    assert.equal(parseMoment('2026年12月22日 上午12:05')?.toISOString(), '2026-12-21T16:05:00.000Z')
    for (const text of ['', '昨晚', '2026-02-31']) assert.equal(parseMoment(text), null, text)
  })
  await check('数值:带单位、千分位;多个数字不猜', () => {
    assert.deepEqual(['62', '62.5 毫秒', '7,213 步', '52次/分', 48].map(parseReading), [62, 62.5, 7213, 52, 48])
    assert.deepEqual(['', '无', '62\n58', null].map(parseReading), [null, null, null, null])
  })
  await check('中文手机的睡眠分段能算出各阶段', () => {
    const { metric, message } = parseHealthUpload({ sleepSegmentsText: ZH_TEXT, hrv: '62 毫秒', restingHr: '52.4', steps: '7,213' }, morning)!
    assert.deepEqual(
      [metric.date, metric.sleepMinutes, metric.deepSleepMinutes, metric.remSleepMinutes, metric.hrv, metric.restingHr, metric.steps],
      [today, 440, 90, 110, 62, 52, 7213],
    )
    assert.match(message, /睡眠 7小时20分/)
    assert.match(message, /没带：环境音量/)
  })
  await check('英文分段数组和直接给聚合值两种旧形状照常可用', () => {
    const english = parseHealthUpload({ sleepSegments: [{ stage: 'Core', start: `${yesterday}T23:10:00+08:00`, end: `${today}T06:40:00+08:00` }] }, morning)!
    assert.equal(english.metric.sleepMinutes, 450)
    const direct = parseHealthUpload({ date: '2026-07-24', sleepMinutes: 450, deepSleepMinutes: 95, hrv: 62 }, morning)!
    assert.deepEqual([direct.metric.date, direct.metric.sleepMinutes, direct.metric.deepSleepMinutes], ['2026-07-24', 450, 95])
  })
  await check('认不出的阶段名算「没读到」,不再记成睡了 0 分钟', () => {
    const upload = parseHealthUpload({ sleepSegmentsText: `???|${yesterday} 23:10|${today} 06:40|27000`, hrv: 60 }, morning)!
    assert.equal(upload.metric.sleepMinutes, null)
    assert.deepEqual(upload.unreadable, ['睡眠'])
  })
  await check('没戴表又报了旧睡眠:不当成昨晚,并说明原因', () => {
    const upload = parseHealthUpload({ sleepSegmentsText: ZH_TEXT, hrv: 60 }, new Date(morning.getTime() + 86_400_000))!
    assert.equal(upload.metric.sleepMinutes, null)
    assert.match(upload.message, /旧数据/)
  })

  await check('空上报:返回 422 和原因,不落空记录', async () => {
    for (const body of [{}, { hrv: '', steps: null, sleepSegmentsText: '' }, { hrv: 0 }]) {
      const { status, data } = await post(body)
      assert.equal(status, 422)
      assert.match(data.message, /锁屏/)
    }
    assert.equal((await db.select().from(healthDailyMetrics)).length, 0)
  })
  await check('分次上报会合并,后一次缺的不清掉前一次的', async () => {
    assert.equal((await post({ hrv: 62, restingHr: 52 })).status, 200)
    const { status, data } = await post({ steps: '8,000 步' })
    assert.equal(status, 200)
    assert.deepEqual([data.metric.hrv, data.metric.restingHr, data.metric.steps], [62, 52, 8000])
    assert.equal((await post({ hrv: 58 })).data.metric.hrv, 58, '新值要能覆盖旧值')
    assert.equal((await db.select().from(healthDailyMetrics)).length, 1)
  })
  await check('几次上报挨得很近:反思排队写,只留一份当前版且不报错', async () => {
    const date = '2026-07-24'
    const { upsertHealthDailyMetric } = await import('../server/lib/pr/health')
    await upsertHealthDailyMetric({ date, hrv: 62 })
    const first = generateDailyReview({ date })
    await upsertHealthDailyMetric({ date, steps: 8000 })
    await Promise.all([first, generateDailyReview({ date }), generateDailyReview({ date })])
    const rows = (await db.select().from(activityReviews)).filter(row => row.subjectId === date)
    assert.equal(rows.filter(row => row.isCurrent).length, 1)
  })
  await check('后台「手工补一天」带的是管理密钥,也能写进来', async () => {
    const { status, data } = await post({ date: '2026-07-20', restingHr: 51 }, 'Bearer test-admin')
    assert.equal(status, 200)
    assert.deepEqual([data.metric.date, data.metric.restingHr], ['2026-07-20', 51])
  })
  await check('密钥没带或不对:401,并告诉手机怎么写', async () => {
    for (const authorization of [null, 'test-token', 'Bearer wrong']) {
      const { status, data } = await post({ hrv: 62 }, authorization)
      assert.equal(status, 401)
      assert.match(data.message, /Bearer/)
    }
  })
  await check('请求体不是 JSON 对象、日期不合法:400', async () => {
    for (const body of ['hrv=62', 'null', '[]', { date: '2026-02-31', hrv: 62 }]) assert.equal((await post(body)).status, 400)
  })

  // 接口触发的反思在后台写,排到它后面等它写完再删库
  await generateDailyReview({ date: today })
  assert.equal((await db.select().from(activityReviews)).filter(row => row.subjectId === today && row.isCurrent).length, 1)
  console.log(`\n全部通过:${checks} 项(TZ=${process.env.TZ ?? '系统默认'})`)
} finally {
  await rm(directory, { recursive: true, force: true })
}
process.exit(0)
