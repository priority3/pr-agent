/**
 * 「别说错话 / 写得出来 / 知道他做了什么」回归测试。
 * 用法:bun run scripts/test-companion-facts.ts
 * 全程使用临时库 + 本机假模型服务,不读真实数据、不联网。
 */
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

// ── 假模型服务:按队列决定每次怎么回,队列空了就正常回一段固定文字 ──
type Reply = { status?: number; text?: string }
const DEFAULT_TEXT =
  '这次 10 公里前半程压得住，第 8 公里掉下来一点又追回去了，最后一公里还有余力。整趟平均心率 150，和你最近几次比不算高，说明强度控制得不错，不是硬顶下来的。清晨出门能跑成这样，节奏感是在的。下一次可以试着把前三公里再放慢一点点，把力气留给后半段，看看最后两公里能不能跑得更从容。'
const queue: Reply[] = []
const prompts: string[] = []
const requests: Array<{ path: string; auth: string | null }> = []
// Reason: 仓库没装 bun 的类型包,只声明用到的这一点,不为测试脚本加依赖。
const { Bun } = globalThis as unknown as {
  Bun: { serve(options: { port: number; fetch(request: Request): Promise<Response> }): { port: number; stop(force: boolean): void } }
}
const modelServer = Bun.serve({
  port: 0,
  async fetch(request) {
    const body = await request.text()
    prompts.push(body)
    requests.push({ path: new URL(request.url).pathname, auth: request.headers.get('authorization') })
    const reply = queue.shift() ?? {}
    if (reply.status) return Response.json({ error: { message: `fake ${reply.status}` } }, { status: reply.status })
    const chunk = (delta: object, finish: string | null) =>
      `data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', created: 1, model: 'fake-model', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
    const text = reply.text ?? DEFAULT_TEXT
    return new Response(`${chunk({ role: 'assistant', content: text }, null)}${chunk({}, 'stop')}data: [DONE]\n\n`, {
      headers: { 'content-type': 'text/event-stream' },
    })
  },
})

// 先覆盖环境再加载业务模块(它们在加载期就读 env)
const directory = await mkdtemp(path.join(tmpdir(), 'pr-facts-test-'))
for (const key of Object.keys(process.env)) if (/^(ANTHROPIC|OPENAI|PR_|RUNPACEFLOW)/.test(key)) delete process.env[key]
Object.assign(process.env, {
  DATABASE_URL: `file:${directory}/test.db`,
  PR_PERSONA_LLM: 'off',
  OPENAI_API_KEY: 'fake-key',
  OPENAI_BASE_URL: `http://127.0.0.1:${modelServer.port}/v1`,
  OPENAI_MODEL: 'fake-model',
})
delete process.env.DATABASE_AUTH_TOKEN

const { getActivitiesDb } = await import('../server/lib/db/client')
const { activities, activityReviews, agentRuns, friendDiaryEntries, memoryItems, splits } = await import('../server/lib/db/schema')
const { and, desc, eq } = await import('drizzle-orm')
const { extractDates, annotatePassedDates } = await import('../server/lib/pr/passed-dates')
const { shanghaiDate, shiftDate, timeOfDayLabel } = await import('../server/lib/pr/shanghai-time')
const { generateBackgroundText } = await import('../server/lib/pr/generate-text')
const { callPrModel } = await import('../server/lib/pr/model')
const { getRecoveryWindow, upsertHealthDailyMetric } = await import('../server/lib/pr/health')
const { createRaceGoal, getRaceGoalContext, raceGoalSummary } = await import('../server/lib/pr/race-goals')
const { generateDailyReview } = await import('../server/lib/pr/daily')
const { buildCompanionProfileContext, buildDailyContext, buildPrContext } = await import('../server/lib/pr/context')
const { buildDailyReviewUserPrompt, buildRuleBasedDailyReview, sleepStatus } = await import('../server/lib/pr/prompts-daily')
const { generateFriendDiary } = await import('../server/lib/pr/diary')
const { generateWeeklyReview } = await import('../server/lib/pr/weekly')
const { catchUpPrReviews, generatePrReviewForActivity, getCurrentPrReview } = await import('../server/lib/pr/review')
const { activitiesProvider } = await import('../server/lib/pr/providers/activities')
const { healthProvider } = await import('../server/lib/pr/providers/health')
const { memoryProvider } = await import('../server/lib/pr/providers/memory')
const { formatSplits } = await import('../server/lib/pr/activity-details')

let checks = 0
async function check(name: string, fn: () => void | Promise<void>) {
  await fn()
  checks++
  console.log(`PASS ${name}`)
}

const today = shanghaiDate()
const day = (offset: number) => shiftDate(today, offset)
const at = (date: string, clock: string) => new Date(`${date}T${clock}:00+08:00`)
const chatInput = { message: '我上次跑得怎么样', today, hasImage: false }
const DIARY_JSON = JSON.stringify({ diary: '这阵子你跑得不多，但每次都认真。', observations: ['清晨出门'], memories: [] })

try {
  const db = await getActivitiesDb()
  const addActivity = async (id: string, date: string, clock: string, km: number, extra: Partial<typeof activities.$inferInsert> = {}) => {
    const start = at(date, clock)
    await db.insert(activities).values({
      id, title: '户外跑步', type: 'running', source: 'test', sourceId: id, startTime: start,
      endTime: new Date(start.getTime() + km * 330_000), duration: km * 330, distance: km * 1000,
      averagePace: 330, averageHeartRate: 150, maxHeartRate: 172, createdAt: start, ...extra,
    })
  }
  const latestRun = async (subjectId: string) =>
    (await db.select().from(agentRuns).where(eq(agentRuns.subjectId, subjectId)).orderBy(desc(agentRuns.createdAt), desc(agentRuns.startedAt))).at(0)

  // ── 日期与时段 ──
  await check('时段按上海时区,与进程时区无关', () => {
    assert.equal(timeOfDayLabel(new Date('2026-12-08T22:30:00Z')), '清晨')
    assert.equal(timeOfDayLabel(new Date('2026-12-08T16:10:00Z')), '夜间')
  })
  await check('日期提取:多写法、沿用年月、跨年;说不准就不判断', () => {
    assert.deepEqual(extractDates('计划参加两场半马：2026-10-18 在遂宁、2026-10-25 在成都。'), ['2026-10-18', '2026-10-25'])
    assert.deepEqual(extractDates('2026年10月18日和25号各一场'), ['2026-10-18', '2026-10-25'])
    assert.deepEqual(extractDates('2026年12月20日和1月3日'), ['2026-12-20', '2027-01-03'])
    assert.deepEqual(extractDates('2026-12-20 和 12-27 两场'), [])
    assert.deepEqual(extractDates('下个月18号跑半马'), [])
    assert.deepEqual(extractDates('想破 4 小时全马，配速 5:30'), [])
  })

  // ── 过期目标 ──
  await addActivity('race-a', day(-60), '07:35', 21.5)
  await addActivity('race-b', day(-53), '07:30', 22, { raceName: '测试马拉松' })
  await check('跑完的比赛附上当天实际跑了什么,没到的不动', async () => {
    const done = await annotatePassedDates(`计划参加两场半马：${day(-60)} 和 ${day(-53)}`)
    assert.match(done, /日期已过去/)
    assert.match(done, /当天跑步 21\.5 km/)
    assert.match(done, /22\.0 km「测试马拉松」/)
    const mixed = await annotatePassedDates(`${day(-60)} 半马，${day(20)} 全马`)
    assert.ok(mixed.includes('其中已过去') && mixed.includes(`还没到：${day(20)}`))
    assert.equal(await annotatePassedDates(`${day(0)} 半马`), `${day(0)} 半马`)
    assert.match(await annotatePassedDates(`${day(-5)} 半马`), /当天无运动记录/)
  })
  await db.insert(memoryItems).values({
    id: 'mem-goal', type: 'goal', status: 'active', content: `用户计划参加两场半马：${day(-60)}、${day(-53)}`,
    evidenceJson: '[]', confidence: 0.9, source: 'test',
  })
  await check('对话里的目标记忆带「已过去」,库里原文不变', async () => {
    assert.match((await memoryProvider.load(chatInput))!.lines[0], /日期已过去/)
    assert.doesNotMatch((await db.select().from(memoryItems))[0].content, /已过去/)
  })
  await check('将来的比赛排在跑完的前面,久远的不再算赛后恢复', async () => {
    for (const [name, offset] of [['旧一', -90], ['旧二', -80], ['旧三', -10], ['下一场', 30]] as const) {
      await createRaceGoal({ name, raceDate: at(day(offset), '08:00'), distanceMeters: 21097.5, targetType: 'finish' })
    }
    const goals = await getRaceGoalContext(3)
    assert.deepEqual(goals.map(goal => goal.name), ['下一场', '旧三', '旧二'])
    assert.match(raceGoalSummary(goals[1]), /赛后恢复/)
    assert.doesNotMatch(raceGoalSummary(goals[2]), /赛后恢复/)
    // 画像里存下的比赛摘要会过期,读取时要滤掉;新旧两种写法都得认
    const { projectFriendProfile } = await import('../server/lib/pr/memory')
    await projectFriendProfile()
    const { activeGoals } = await buildCompanionProfileContext()
    assert.ok(activeGoals.every(goal => !/已结束|还有 \d+ 天/.test(goal)), activeGoals.join('；'))
  })

  // ── 每日反思 ──
  await upsertHealthDailyMetric({ date: day(-110), source: 'test' })
  await upsertHealthDailyMetric({ date: day(-1), sleepMinutes: 400, hrv: 55, source: 'test' })
  await check('当天没数据:不写反思、不调模型,也不拿昨天的顶替', async () => {
    const before = prompts.length
    const result = await generateDailyReview()
    assert.deepEqual([result.generated, result.subjectId, 'skipped' in result && result.skipped], [false, today, 'no_health_data'])
    await upsertHealthDailyMetric({ date: today, source: 'test' }) // 上报了但全空
    assert.equal((await generateDailyReview({ force: true })).generated, false)
    assert.equal(prompts.length, before)
    assert.equal((await db.select().from(activityReviews)).length, 0)
  })
  await check('模型故障:先存模板并记下原因;之后再跑会补写成功', async () => {
    await upsertHealthDailyMetric({ date: today, sleepMinutes: 430, hrv: 62, restingHr: 52, source: 'test' })
    queue.push({ status: 401 })
    assert.equal((await generateDailyReview()).model, 'rule-based-daily-v1')
    const failed = await latestRun(today)
    assert.equal(failed?.trigger, 'daily_review')
    assert.equal(failed?.errorCode, 'rule_based_fallback')
    assert.match(failed?.errorMessage ?? '', /401/)
    assert.equal((await generateDailyReview()).model, 'fake-model')
    assert.equal((await generateDailyReview()).generated, false)
    assert.match(prompts.at(-1)!, /日期已过去/)
    assert.ok(!prompts.at(-1)!.includes(day(-110)), '几个月前的空记录不该出现')
  })

  await check('Chat 格式真的走 /chat/completions,带配置的密钥,不夹带私有字段', () => {
    assert.ok(requests.every(item => item.path === '/v1/chat/completions' && item.auth === 'Bearer fake-key'))
    const body = JSON.parse(prompts.at(-1)!)
    assert.equal(body.max_tokens, 3000)
    assert.ok(!('store' in body) && !('max_completion_tokens' in body))
    assert.equal(body.messages[0].role, 'system')
  })

  // ── 重试与空响应 ──
  const call = { system: 's', user: 'u', eventContext: { sessionId: 't', runId: 't' }, retryDelaysMs: [1, 1] }
  await check('偶发 500 和空响应会重试;全失败时带齐每次原因;401 不重试', async () => {
    queue.push({ status: 500 }, { text: '' })
    assert.equal((await generateBackgroundText(call)).content, DEFAULT_TEXT)
    queue.push({ status: 500 }, { text: '' }, { status: 503 })
    await assert.rejects(generateBackgroundText(call), /500[\s\S]*空内容[\s\S]*503/)
    const before = prompts.length
    queue.push({ status: 401 })
    await assert.rejects(generateBackgroundText(call), /401/)
    assert.equal(prompts.length, before + 1)
  })
  await check('对话的空响应兜底文案保持不变', async () => {
    queue.push({ text: '' })
    assert.match((await callPrModel('s', 'u')).content, /没能得出结论/)
  })

  // ── 复盘 ──
  await addActivity('run-1', day(-2), '06:32', 10)
  for (let km = 1; km <= 10; km++) {
    await db.insert(splits).values({ id: `s${km}`, activityId: 'run-1', kilometer: km, duration: 325 + km, pace: 325 + km, distance: 1000, averageHeartRate: 140 + km })
  }
  await check('复盘:失败留模板并记原因,补写任务随后换成模型写的', async () => {
    queue.push({ status: 401 })
    assert.equal((await generatePrReviewForActivity('run-1', { trigger: 'activity_synced' }))?.model, 'rule-based-v1')
    assert.match((await latestRun('run-1'))?.errorMessage ?? '', /401/)
    const result = await catchUpPrReviews()
    assert.deepEqual([result.pending, result.generated], [1, 1], '只补近 7 天的,两场旧比赛不动')
    assert.equal((await getCurrentPrReview('run-1'))?.model, 'fake-model')
    assert.equal((await catchUpPrReviews()).pending, 0)
    assert.match(prompts.at(-1)!, /清晨 06:32/)
  })
  await check('评审不过会让模型重写,而不是直接退模板', async () => {
    queue.push({ text: '跑得不错。' })
    assert.equal((await generatePrReviewForActivity('run-1', { force: true }))?.content, DEFAULT_TEXT)
  })
  await check('模型故障时重新生成,不会用模板顶掉已有复盘', async () => {
    const before = await getCurrentPrReview('run-1')
    queue.push({ status: 401 })
    assert.equal((await generatePrReviewForActivity('run-1', { force: true }))?.id, before?.id)
    assert.equal((await getCurrentPrReview('run-1'))?.model, 'fake-model')
  })

  // ── 日记 ──
  await check('周总结先跑、且有历史模板日记时,日记照常由模型写', async () => {
    await generateWeeklyReview()
    assert.equal((await db.select().from(friendDiaryEntries)).length, 0, '周总结不再写日记')
    await db.insert(friendDiaryEntries).values({ id: 'old', periodStart: at(day(-6), '00:00'), periodEnd: new Date(), content: '模板', model: 'rule-based-diary-v1' })
    queue.push({ text: DIARY_JSON })
    const diary = await generateFriendDiary()
    assert.deepEqual([diary.generated, diary.model], [true, 'fake-model'])
    assert.equal((await generateFriendDiary()).generated, false)
  })
  await check('周总结不拿跑完的比赛倒计时', async () => {
    const [weekly] = await db.select().from(activityReviews).where(and(eq(activityReviews.kind, 'pr_weekly_review'), eq(activityReviews.isCurrent, true)))
    assert.match(weekly.content, /下一场/)
    assert.doesNotMatch(weekly.content, /还有 -/)
  })

  // ── 对话上下文 ──
  await check('最近一次带时刻、最高心率、分段和模型写的复盘', async () => {
    const text = (await activitiesProvider.load(chatInput))!.lines.join('\n')
    assert.match(text, /清晨 06:32/)
    assert.match(text, /最高 172/)
    assert.match(text, /第8公里 5'33" 心率148/)
    assert.ok(text.includes(DEFAULT_TEXT))
    assert.doesNotMatch(text, /「户外跑步」/)
  })
  await check('查某天带分段和复盘,查一段时间不带', async () => {
    const one = JSON.parse(await activitiesProvider.executeTool!('query_activities', { date: day(-2) }))
    assert.ok(one.activities[0].splits && one.activities[0].review)
    const many = JSON.parse(await activitiesProvider.executeTool!('query_activities', { after: day(-90), limit: 100 }))
    assert.equal(many.count, 3)
    assert.ok(many.activities.every((item: { splits?: string }) => item.splits === undefined))
  })
  await check('模板复盘不进对话;新活动没有分段也不报错', async () => {
    await addActivity('run-2', day(-1), '19:10', 5, { title: '雨里的五公里' })
    queue.push({ status: 401 })
    await generatePrReviewForActivity('run-2')
    const text = (await activitiesProvider.load(chatInput))!.lines.join('\n')
    assert.match(text, /晚间 19:10.*「雨里的五公里」/)
    assert.doesNotMatch(text, /你当时写的复盘/)
  })
  await check('分段过长按 5 公里合并,骑行说时速', () => {
    const rows = Array.from({ length: 22 }, (_, index) => ({ kilometer: index + 1, pace: 120, distance: 1000, averageHeartRate: null }))
    assert.equal(formatSplits(rows, 'cycling')?.split('；').length, 5)
    assert.match(formatSplits(rows, 'cycling')!, /第1-5公里 30\.0km\/h/)
    assert.equal(formatSplits([], 'running'), null)
  })
  await check('身体数据标明是哪天的;只剩很久以前的就说没有', async () => {
    assert.match((await healthProvider.load(chatInput))!.lines[0], /今天/)
    const { healthDailyMetrics } = await import('../server/lib/db/schema')
    for (const date of [today, day(-1)]) await db.delete(healthDailyMetrics).where(eq(healthDailyMetrics.date, date))
    const block = (await healthProvider.load(chatInput))!
    assert.match(block.lines[0], /没有身体数据/)
    assert.equal((block.data as { hasHealth: boolean }).hasHealth, false)
  })

  // ── 不戴表睡觉:只有步数(上一项已清掉今天和昨天的记录) ──
  await upsertHealthDailyMetric({ date: today, steps: 6064, source: 'test' })
  await check('只有步数:反思看得到最近的运动,不把缺睡眠当异常', async () => {
    const context = await buildDailyContext(today)
    assert.equal(sleepStatus(context), 'absent')
    const evening = buildDailyReviewUserPrompt(context, at(today, '19:10'))
    assert.match(evening, /晚间 19:10/)
    assert.match(evening, /今天到现在走了 6064 步/)
    assert.match(evening, /2天前）：running 10km/)
    assert.match(evening, /\d+ 天前已结束/, '跑完的比赛要写清是多久以前')
    assert.doesNotMatch(evening, /顺口问一句|近 7 晚|HRV -|静息心率 -/)
    assert.match(buildDailyReviewUserPrompt(context, at(today, '07:10')), /多半是过去一天的/)
    assert.doesNotMatch(buildRuleBasedDailyReview(context), /手表|睡/)
  })
  await check('模型还是问起手表:打回重写,不落库', async () => {
    queue.push({ text: '昨晚手表没戴吧？睡眠数据一片空白，我这边啥也没收到。' })
    const before = prompts.length
    assert.equal((await generateDailyReview({ force: true })).model, 'fake-model')
    assert.equal(prompts.length, before + 2)
    const [review] = await db.select().from(activityReviews)
      .where(and(eq(activityReviews.kind, 'pr_recovery_review'), eq(activityReviews.subjectId, today), eq(activityReviews.isCurrent, true)))
    assert.equal(review.content, DEFAULT_TEXT)
  })
  await check('只有步数不算恢复数据:复盘、周总结和对话都不谈恢复状态', async () => {
    assert.equal((await getRecoveryWindow(today, 7)).length, 0)
    await addActivity('run-today', today, '00:05', 5)
    assert.equal((await buildPrContext('run-today'))!.healthDailyMetrics.length, 0)
    const block = (await healthProvider.load(chatInput))!
    assert.equal((block.data as { hasHealth: boolean }).hasHealth, false)
    assert.match(block.lines[0], /步数 6064/)
    assert.doesNotMatch(block.lines[0], /unknown|睡 -|HRV/)
    await generateWeeklyReview({ force: true })
    const [weekly] = await db.select().from(activityReviews).where(and(eq(activityReviews.kind, 'pr_weekly_review'), eq(activityReviews.isCurrent, true)))
    assert.doesNotMatch(weekly.content, /unknown|未知/)
  })
  await check('前一晚还有睡眠、昨晚断了:只在当天问一次;又戴表睡了就照常聊', async () => {
    await upsertHealthDailyMetric({ date: day(-1), sleepMinutes: 430, hrv: 60, source: 'test' })
    const missed = await buildDailyContext(today)
    assert.equal(sleepStatus(missed), 'missed')
    assert.match(buildDailyReviewUserPrompt(missed), /是不是没戴表/)
    assert.equal(sleepStatus({ ...missed, date: day(1), todayHealth: null }), 'absent')
    await upsertHealthDailyMetric({ date: today, sleepMinutes: 450, source: 'test' })
    const read = await buildDailyContext(today)
    assert.equal(sleepStatus(read), 'read')
    assert.match(buildDailyReviewUserPrompt(read), /昨晚睡 7小时30分[\s\S]*近 7 晚/)
  })

  console.log(`\n全部通过:${checks} 项(TZ=${process.env.TZ ?? '系统默认'})`)
} finally {
  modelServer.stop(true)
  await rm(directory, { recursive: true, force: true })
}
process.exit(0)
