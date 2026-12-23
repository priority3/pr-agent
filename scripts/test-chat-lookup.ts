/**
 * 「没查过别说查不到 / 没收到别说没戴表」回归测试。
 * 用法:bun run scripts/test-chat-lookup.ts
 * 全程使用临时库 + 本机假模型服务;除本机外的网络请求一律拦下并记录。
 */
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

// ── 假模型:按系统提示词认出是哪一种调用,各自回什么由用例设置 ──
const NO_RACE = '{"racePlans":[]}'
const replies = { extract: NO_RACE, chat: ['好的'] as string[] }
const chatPrompts: string[] = []
// Reason: 仓库没装 bun 的类型包,只声明用到的这一点,不为测试脚本加依赖。
const { Bun } = globalThis as unknown as {
  Bun: { serve(options: { port: number; fetch(request: Request): Promise<Response> }): { port: number; stop(force: boolean): void } }
}
const modelServer = Bun.serve({
  port: 0,
  async fetch(request) {
    const body = await request.text()
    let text = '{}'
    if (body.includes('你是赛事计划提取器')) text = replies.extract
    else if (body.includes('你是 PR。正在跟你聊天')) {
      chatPrompts.push(body)
      text = (replies.chat.length > 1 ? replies.chat.shift() : replies.chat[0])!
    }
    const chunk = (delta: object, finish: string | null) =>
      `data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', created: 1, model: 'fake-model', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
    return new Response(`${chunk({ role: 'assistant', content: text }, null)}${chunk({}, 'stop')}data: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } })
  },
})
const outside: string[] = []
const realFetch = globalThis.fetch
globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : String(input))
  if (url.hostname === '127.0.0.1') return realFetch(input, init)
  outside.push(url.hostname)
  return Promise.reject(new Error('测试不联网'))
}) as typeof fetch

// 先覆盖环境再加载业务模块(它们在加载期就读 env)
const directory = await mkdtemp(path.join(tmpdir(), 'pr-lookup-test-'))
for (const key of Object.keys(process.env)) if (/^(ANTHROPIC|OPENAI|PR_|RUNPACEFLOW|TAVILY|HEALTH_)/.test(key)) delete process.env[key]
Object.assign(process.env, {
  DATABASE_URL: `file:${directory}/test.db`, PR_PERSONA_LLM: 'off',
  OPENAI_API_KEY: 'fake-key', OPENAI_BASE_URL: `http://127.0.0.1:${modelServer.port}/v1`, OPENAI_MODEL: 'fake-model',
})
delete process.env.DATABASE_AUTH_TOKEN

const { getActivitiesDb } = await import('../server/lib/db/client')
const { conversationThreads, racePlans } = await import('../server/lib/db/schema')
const { like } = await import('drizzle-orm')
const { chatWithPr } = await import('../server/lib/pr/chat')
const { buildChatHistory } = await import('../server/lib/pr/chat-history')
const { listConversationMessages } = await import('../server/lib/pr/conversation-store')
const { evaluateChatReply } = await import('../server/lib/pr/evaluator')
const { upsertHealthDailyMetric } = await import('../server/lib/pr/health')
const { healthProvider } = await import('../server/lib/pr/providers/health')
const { raceGoalsProvider } = await import('../server/lib/pr/providers/race-goals')
const { expectedRaceYear, lookedUpRaceDate, mentionsRace, raceDateLines, validateRaceDate } = await import('../server/lib/pr/race-date-research')
const { getRacePlan, saveRacePlans } = await import('../server/lib/pr/race-plans')
const { researchRaceDateByName, researchRacePlan } = await import('../server/lib/pr/race-research')
const { fetchPublicPage } = await import('../server/lib/pr/race-web')
const { hasUnsupportedRecoveryClaim } = await import('../server/lib/pr/recovery-claims')
const { shanghaiDate, shiftDate } = await import('../server/lib/pr/shanghai-time')
const { default: prData } = await import('../server/routes/pr-data')

let checks = 0
async function check(name: string, fn: () => void | Promise<void>) {
  await fn()
  checks++
  console.log(`PASS ${name}`)
}

const today = shanghaiDate()
const nextYear = Number(today.slice(0, 4)) + 1
const raceDay = `${nextYear}-02-28`
const chatInput = { message: '昨晚睡得怎么样', today, hasImage: false }
const ASK = '明年的眉山仁寿半马是什么时候 我预报名了'
const page = (url: string, text: string, authority: 'official' | 'unverified' = 'unverified') =>
  ({ url, title: '仁寿半马报名官宣', text, fetchedAt: new Date().toISOString(), authority })
const QUOTE = `${nextYear}眉山仁寿半程马拉松将于${nextYear}年2月28日在仁寿体育场鸣枪开跑`
const NEWS = page('https://news.example.com/a', `【赛事快讯】${QUOTE}。报名时间为${nextYear}年1月5日。`)
const dateDeps = (documents: Array<ReturnType<typeof page>>, sources: unknown[], calls = { model: 0, queries: [] as string[] }) => ({
  search: async (query: string) => { calls.queries.push(query); return documents.map(document => ({ url: document.url })) },
  read: async (url: string) => documents.find(document => document.url === url)!,
  model: async () => { calls.model++; return { content: JSON.stringify({ sources }), model: 'fixture', provider: 'claude' as const } },
})

try {
  const db = await getActivitiesDb()

  // ── 睡眠:如实说没有,不算编造 ──
  await check('如实说没有、提问、建议都放行', () => {
    for (const text of [
      '昨晚的睡眠我这边没有记录，手机今天还没上报，最近一次是昨天的步数。', '你昨晚睡得怎么样？', '今晚早点睡，睡够 8 小时再说。',
      'HRV 和静息心率也都没有，没法判断恢复得怎么样。', '不知道你昨晚睡了几小时。',
    ]) assert.equal(hasUnsupportedRecoveryClaim(text), false, text)
  })
  await check('编出来的数字和评价照拦', () => {
    for (const text of ['昨晚睡了 7 小时，挺好的。', '你的 HRV 62，恢复得不错。', '静息心率 52，状态在线。', '睡眠不错，可以上强度。', '昨晚睡够 7 小时了。'])
      assert.equal(hasUnsupportedRecoveryClaim(text), true, text)
  })
  await check('复述他自己报的数字不算编造,换个数字就算', () => {
    assert.equal(hasUnsupportedRecoveryClaim('睡了 5 小时确实少了点。', '我昨晚只睡了5小时'), false)
    assert.equal(hasUnsupportedRecoveryClaim('睡了 8 小时，够了。', '我昨晚只睡了5小时'), true)
  })

  // ── 数据到了没有 ──
  await upsertHealthDailyMetric({ date: shiftDate(today, -1), steps: 6064, source: 'shortcuts' })
  await check('今天还没上报:说清还没收到、最近一次是哪天,不等于没戴表', async () => {
    const block = (await healthProvider.load(chatInput))!
    const text = block.lines.join('\n')
    assert.match(text, /今天手机还没上报/)
    assert.match(text, new RegExp(`最近一次收到的是 ${shiftDate(today, -1)}`))
    assert.match(text, /不等于没戴表/)
  })
  let threadId = ''
  await check('问睡眠且没收到:回复带同步按钮,重开会话还在;一次就过,不白等重写', async () => {
    replies.chat = ['昨晚的睡眠还没收到，手机今天还没上报，最近一次是昨天的步数。']
    const before = chatPrompts.length
    const result = await chatWithPr({ message: '昨晚睡得怎么样' })
    threadId = result.threadId
    assert.deepEqual(result.healthSync, { shortcut: 'RunPaceFlow健康上报' })
    assert.deepEqual(result.warnings, [])
    assert.equal(chatPrompts.length, before + 1)
    const messages = await listConversationMessages(threadId)
    assert.deepEqual(messages.find(message => message.role === 'assistant')!.healthSync, { shortcut: 'RunPaceFlow健康上报' })
    assert.equal(messages.find(message => message.role === 'user')!.healthSync, null)
  })
  await check('没问身体数据就不出现按钮', async () => {
    assert.equal((await chatWithPr({ message: '今天吃什么好', threadId })).healthSync, null)
  })
  await check('查询接口要登录,且不含读数', async () => {
    assert.equal((await prData.request('/health-status')).status, 401)
    const { getHealthFreshness } = await import('../server/lib/pr/health-freshness')
    assert.doesNotMatch(JSON.stringify(await getHealthFreshness()), /6064/)
  })
  await upsertHealthDailyMetric({ date: today, steps: 1200, source: 'shortcuts' })
  await check('今天报过了但没有睡眠:说没有记录,不再给按钮', async () => {
    const text = (await healthProvider.load(chatInput))!.lines.join('\n')
    assert.match(text, /今天手机已上报，收到：步数/)
    assert.match(text, /没有睡眠记录/)
    assert.equal((await chatWithPr({ message: '昨晚睡得怎么样', threadId })).healthSync, null)
  })

  // ── 旧查询结果会过期 ──
  await check('半小时前的查询结果不再沿用;身体数据和同步每次都重查', () => {
    const now = new Date()
    const row = (minutesAgo: number, name: string) => ({
      role: 'assistant', content: '嗯', createdAt: new Date(now.getTime() - minutesAgo * 60_000),
      contextJson: JSON.stringify({ toolCalls: [{ name, input: {}, resultPreview: '结果' }] }),
    })
    const rows = [row(60, 'query_race_details'), row(5, 'query_activities'), row(4, 'query_health_daily'), row(3, 'sync_activities')]
    const { priorToolCalls } = buildChatHistory(rows as Parameters<typeof buildChatHistory>[0], now)
    assert.equal(priorToolCalls.length, 1)
    assert.match(priorToolCalls[0], /query_activities/)
  })

  await check('存计划的事务和后台写库同时进行:都写得进去,谁也不丢', async () => {
    const quote = '打算参加测试半马'
    const make = (index: number) => ({ name: `测试${index}半马`, city: `测试${index}`, raceDate: null, distanceMeters: 21097.5, status: 'needs_confirmation' as const,
      evidence: { messageId: `t${index}`, messageCreatedAt: `${today}T02:00:00Z`, originalText: quote, quote, source: 'user_text' as const, imageUrl: null, dateText: null, dateReference: today } })
    const background = async (index: number) => {
      for (let step = 0; step < 20; step++) await db.insert(conversationThreads).values({ id: `bg-${index}-${step}`, title: '后台' })
    }
    await Promise.all([background(0), saveRacePlans([make(1), make(2)]), background(1), saveRacePlans([make(3)]), background(2)])
    assert.equal((await db.select().from(conversationThreads)).filter(row => row.id.startsWith('bg-')).length, 60)
    assert.equal((await db.select().from(racePlans)).length, 3)
    await db.delete(racePlans)
    await db.delete(conversationThreads).where(like(conversationThreads.id, 'bg-%'))
  })

  // ── 没有日期的比赛 ──
  const evidence = {
    messageId: 'm1', messageCreatedAt: `${today}T02:00:00Z`, originalText: ASK, quote: ASK, source: 'user_text' as const,
    imageUrl: null, dateText: null, dateReference: today,
  }
  const [plan] = await saveRacePlans([{ name: '眉山仁寿半马', city: '眉山', raceDate: null, distanceMeters: 21097.5, status: 'needs_confirmation', evidence }])
  await check('认得出是哪场、哪一届', () => {
    assert(mentionsRace(plan, '仁寿半马哪天') && mentionsRace(plan, '2027眉山市·仁寿县半程马拉松'))
    assert(!mentionsRace(plan, '眉山东坡半程马拉松在仁寿体育场起跑') && !mentionsRace({ name: '成都马拉松', city: '成都' }, '成都双遗马拉松') && !mentionsRace(plan, '成都马拉松'))
    assert.equal(expectedRaceYear(plan), nextYear)
    assert.equal(expectedRaceYear({ ...plan, name: '2028仁寿半马' }), 2028)
  })
  await check('还没查过和查失败分开说,都不叫「未查到」', async () => {
    assert.match(raceDateLines(null, today)[0], /还没联网查过/)
    replies.chat = ['网上没连上，这会儿没查成。']
    const result = await chatWithPr({ message: ASK })
    assert(outside.includes('www.bing.com'), '问到没有日期的比赛,回答前应当先去搜')
    assert.deepEqual(result.warnings, [])
    const block = (await raceGoalsProvider.load({ ...chatInput, message: ASK }))!
    assert(block.lines.some(line => /联网查了但没查成/.test(line)))
    assert(!block.lines.some(line => /比赛路线|补给站/.test(line)))
  })
  await check('只认网页里真写着的比赛日', () => {
    const judge = (source: object, document = NEWS) => lookedUpRaceDate(validateRaceDate({ sources: [{ index: 0, raceDate: raceDay, quote: QUOTE, ...source }] }, plan, [document], today))
    assert.equal(judge({}), raceDay)
    assert.equal(judge({ raceDate: `${nextYear}-03-01` }), null)
    assert.equal(judge({ quote: `${nextYear}眉山仁寿半程马拉松${nextYear}年2月28日举行（网页里没有这句）` }), null)
    const signUp = `${nextYear}眉山仁寿半程马拉松报名时间为${nextYear}年1月5日`
    assert.equal(judge({ raceDate: `${nextYear}-01-05`, quote: signUp }, page('https://x.example.com', signUp)), null)
    const past = '2020眉山仁寿半程马拉松于2020年2月23日举行'
    assert.equal(judge({ raceDate: '2020-02-23', quote: past }, page('https://x.example.com', past)), null)
    const other = QUOTE.replace('仁寿半程', '东坡半程')
    assert.equal(judge({ quote: other }, page('https://x.example.com', other)), null)
  })
  await check('几处日期不一致:列出双方,不挑一个', () => {
    const second = page('https://b.example.com', QUOTE.replace('28日', '27日'))
    const research = validateRaceDate({ sources: [{ index: 0, raceDate: raceDay, quote: QUOTE }, { index: 1, raceDate: `${nextYear}-02-27`, quote: second.text }] }, plan, [NEWS, second], today)
    assert.equal(lookedUpRaceDate(research), null)
    const lines = raceDateLines(research, today)
    assert.match(lines[0], /互相矛盾/)
    assert(lines.some(line => line.includes('27日')) && lines.some(line => line.includes('28日')))
  })
  await check('无关网页不送给模型,如实说查过没找到', async () => {
    const calls = { model: 0, queries: [] as string[] }
    const research = await researchRacePlan(plan.id, { force: true }, dateDeps([page('https://baike.example.com', '仁寿县，隶属四川省眉山市，是四川省人口大县。'.repeat(4))], [], calls))
    assert.equal(calls.model, 0)
    assert.match(calls.queries[0], new RegExp(`${nextYear}眉山仁寿半程马拉松`))
    assert.match(raceDateLines(research, today)[0], /联网查过，没找到.*官方公布没有不清楚/)
  })
  await check('查到了:带日期、倒计时、来源和原文,标明他还没确认;结果存得下来', async () => {
    await researchRacePlan(plan.id, { force: true }, dateDeps([NEWS], [{ index: 0, raceDate: raceDay, quote: QUOTE }]))
    assert.equal(lookedUpRaceDate((await getRacePlan(plan.id))!.research), raceDay)
    assert.equal((await getRacePlan(plan.id))!.raceDate, null)
    const text = (await raceGoalsProvider.load({ ...chatInput, message: ASK }))!.lines.join('\n')
    assert.match(text, new RegExp(`联网查到是 ${raceDay}（还有 \\d+ 天），他还没确认`))
    assert(text.includes(NEWS.url) && text.includes(QUOTE))
  })
  await check('查到之后照着说倒计时,评审放行;缓存期内不再搜', async () => {
    const days = Math.round((Date.parse(raceDay) - Date.parse(today)) / 86400000)
    replies.chat = [`网上查到眉山仁寿半马还有 ${days} 天，是 ${raceDay}。`]
    const searched = outside.length
    assert.deepEqual((await chatWithPr({ message: ASK })).warnings, [])
    assert.equal(outside.length, searched)
  })
  await check('他回一句确认,就成为正式计划和目标', async () => {
    const quote = `我要跑${nextYear}年2月28日的眉山仁寿半马`
    replies.extract = JSON.stringify({ racePlans: [{ name: '眉山仁寿半马', city: '眉山', distanceMeters: 21097.5, dateText: `${nextYear}年2月28日`, quote, source: 'user_text', intent: 'planned' }] })
    replies.chat = ['记下了。']
    await chatWithPr({ message: quote })
    replies.extract = NO_RACE
    const saved = (await getRacePlan(plan.id))!
    assert.equal(saved.raceDate, raceDay)
    assert.equal(saved.status, 'active')
    assert(saved.goalId)
    assert.equal((await db.select().from(racePlans)).length, 1)
  })
  await check('没存过的比赛:没查就说查不到、没搜到就说官方没公布,都会被打回', async () => {
    const context = { hasHealth: false, hasMemoryOrHabit: true, doNotAssume: [], hasEnvironment: true, userMessage: '明年无锡马拉松是哪天' }
    assert.deepEqual(evaluateChatReply('这个我查不到。', { ...context, raceLookupDone: false }).warnings, ['race_lookup_skipped'])
    assert.deepEqual(evaluateChatReply('联网查过，没找到。', { ...context, raceLookupDone: true }).warnings, [])
    assert.deepEqual(evaluateChatReply('没找到那次记录。', { ...context, userMessage: '我上次半马是什么时候', raceLookupDone: false }).warnings, [])
    for (const text of ['网上没找到，官方也还没公布。', '组委会尚未官宣日期。'])
      assert.deepEqual(evaluateChatReply(text, { ...context, raceLookupDone: true }).warnings, ['race_unpublished_claim'], text)
    for (const text of ['我没搜到，不代表官方没公布。', '官方有没有公布我不确定。', '官方定在 2 月 28 日。'])
      assert.deepEqual(evaluateChatReply(text, { ...context, raceLookupDone: true }).warnings, [], text)
    const before = chatPrompts.length
    replies.chat = ['这个我查不到。', '联网没连上，这会儿没查成。']
    assert.equal((await chatWithPr({ message: '明年无锡马拉松是哪天' })).answer, '联网没连上，这会儿没查成。')
    assert.equal(chatPrompts.length, before + 2)
    assert.match(chatPrompts.at(-1)!, /先用 query_race_details 查一次/)
  })
  await check('没存过的比赛也能按名字查,不落库;给了链接就只读那个链接', async () => {
    const quote = `${nextYear}无锡马拉松定于${nextYear}年3月21日开跑`
    const calls = { model: 0, queries: [] as string[] }
    const deps = dateDeps([page('https://w.example.com', quote.repeat(3))], [{ index: 0, raceDate: `${nextYear}-03-21`, quote }], calls)
    const research = await researchRaceDateByName({ name: `${nextYear}无锡马拉松` }, ['https://w.example.com'], deps)
    assert.equal(lookedUpRaceDate(research), `${nextYear}-03-21`)
    assert.equal(calls.queries.length, 0)
    assert.equal((await db.select().from(racePlans)).length, 1)
  })
  await check('读网页前仍然挡住内网地址', async () => {
    await assert.rejects(fetchPublicPage('http://127.0.0.1/'), /保留地址/)
    await assert.rejects(fetchPublicPage('http://localhost/'), /本地地址/)
  })

  console.log(`\n全部通过:${checks} 项(TZ=${process.env.TZ ?? '系统默认'})`)
} finally {
  modelServer.stop(true)
  await rm(directory, { recursive: true, force: true })
}
process.exit(0)
