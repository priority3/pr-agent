/**
 * 联网搜索(百度千帆)回归测试:密钥怎么填、怎么用、出错怎么说,以及查比赛走同一个搜索。
 * 用法:bun run scripts/test-web-search.ts
 * 全程使用临时库 + 本机假模型服务 + 假的千帆接口,不联网,不需要真密钥。
 */
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

const FAKE_KEY = 'fake-baidu-key-0001'
// ── 假模型:chat 里依次回放;给 tool 就发起一次工具调用 ──
type ChatReply = string | { tool: string; args: object }
const replies = { chat: ['好的'] as ChatReply[], date: '{"sources":[]}' }
const chatPrompts: string[] = []
// Reason: 仓库没装 bun 的类型包,只声明用到的这一点,不为测试脚本加依赖。
const { Bun } = globalThis as unknown as {
  Bun: { serve(options: { port: number; fetch(request: Request): Promise<Response> }): { port: number; stop(force: boolean): void } }
}
const modelServer = Bun.serve({
  port: 0,
  async fetch(request) {
    const body = await request.text()
    let reply: ChatReply = '{}'
    if (body.includes('你是赛事计划提取器')) reply = '{"racePlans":[]}'
    else if (body.includes('你是赛事日期抽取器')) reply = replies.date
    else if (body.includes('你是 PR。正在跟你聊天')) {
      chatPrompts.push(body)
      reply = (replies.chat.length > 1 ? replies.chat.shift() : replies.chat[0])!
    }
    const delta = typeof reply === 'string'
      ? { role: 'assistant', content: reply }
      : { role: 'assistant', tool_calls: [{ index: 0, id: `call_${chatPrompts.length}`, type: 'function', function: { name: reply.tool, arguments: JSON.stringify(reply.args) } }] }
    const chunk = (data: object, finish: string | null) =>
      `data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', created: 1, model: 'fake-model', choices: [{ index: 0, delta: data, finish_reason: finish }] })}\n\n`
    return new Response(`${chunk(delta, null)}${chunk({}, typeof reply === 'string' ? 'stop' : 'tool_calls')}data: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } })
  },
})
// ── 假千帆:记下收到的请求,按用例设置返回 ──
const baidu = { calls: [] as Array<{ auth: string; body: any }>, status: 200, body: { references: [] } as object }
const outside: string[] = []
const realFetch = globalThis.fetch
globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : String(input))
  if (url.hostname === '127.0.0.1') return realFetch(input, init)
  if (url.hostname === 'qianfan.baidubce.com') {
    baidu.calls.push({ auth: new Headers(init?.headers).get('authorization') ?? '', body: JSON.parse(String(init?.body)) })
    return Promise.resolve(Response.json(baidu.body, { status: baidu.status }))
  }
  outside.push(url.hostname)
  return Promise.reject(new Error('测试不联网'))
}) as typeof fetch

// 先覆盖环境再加载业务模块(它们在加载期就读 env)
const directory = await mkdtemp(path.join(tmpdir(), 'pr-search-test-'))
for (const key of Object.keys(process.env)) if (/^(ANTHROPIC|OPENAI|PR_|RUNPACEFLOW|TAVILY|HEALTH_|BAIDU|ADMIN|SETTINGS)/.test(key)) delete process.env[key]
Object.assign(process.env, {
  DATABASE_URL: `file:${directory}/test.db`, PR_PERSONA_LLM: 'off', ADMIN_PASSWORD: 'local-test', ADMIN_SESSION_SECRET: 'local-test-session-secret-0123456789',
  SETTINGS_ENCRYPTION_KEY: 'local-test-encryption-key-0123456789',
  OPENAI_API_KEY: 'fake-key', OPENAI_BASE_URL: `http://127.0.0.1:${modelServer.port}/v1`, OPENAI_MODEL: 'fake-model',
})
delete process.env.DATABASE_AUTH_TOKEN

const { invalidateRuntimeOverridesCache } = await import('../server/lib/config')
const { getActivitiesDb } = await import('../server/lib/db/client')
const { runtimeSettings, sessionEvents } = await import('../server/lib/db/schema')
const { chatWithPr } = await import('../server/lib/pr/chat')
const { listConversationMessages } = await import('../server/lib/pr/conversation-store')
const { evaluateChatReply } = await import('../server/lib/pr/evaluator')
const { RECOVERY_TEXT } = await import('../server/lib/pr/health')
const { executeProviderTool, providerTools } = await import('../server/lib/pr/providers/registry')
const { lookedUpRaceDate } = await import('../server/lib/pr/race-date-research')
const { getRacePlan, saveRacePlans } = await import('../server/lib/pr/race-plans')
const { researchRacePlan } = await import('../server/lib/pr/race-research')
const { shanghaiDate } = await import('../server/lib/pr/shanghai-time')
const { fitQuery, searchWeb } = await import('../server/lib/pr/web-search')
const { listOverrideViews, setOverride } = await import('../server/lib/runtime-overrides')
const { default: settings } = await import('../server/routes/settings')

let checks = 0
async function check(name: string, fn: () => void | Promise<void>) {
  await fn()
  checks++
  console.log(`PASS ${name}`)
}
const toolNames = async () => (await providerTools()).map(tool => tool.name)
const setKey = async (value: string) => { await setOverride('BAIDU_SEARCH_API_KEY', value); invalidateRuntimeOverridesCache() }

const today = shanghaiDate()
const nextYear = Number(today.slice(0, 4)) + 1
const raceDay = `${nextYear}-02-28`
const QUOTE = `${nextYear}年眉山仁寿半程马拉松定档于2月28日,在仁寿体育场鸣枪开跑`
const news = { id: 1, type: 'web', title: '仁寿半马报名官宣', url: 'https://zhuanlan.example.com/p/1', website: '知乎', date: `${today} 08:00:00`, content: `【赛事】${QUOTE}。${'赛道平坦,适合创造个人最好成绩。'.repeat(4)}` }
const noise = { id: 2, type: 'web', title: '仁寿县', url: 'https://baike.example.com/renshou', website: '百科', date: '2024-01-01', content: '仁寿县,隶属四川省眉山市。'.repeat(8) }

try {
  const db = await getActivitiesDb()

  await check('没填密钥:模型看不到 web_search,也不讲联网口径', async () => {
    assert(!(await toolNames()).includes('web_search'))
    await chatWithPr({ message: '你好' })
    assert(!chatPrompts.at(-1)!.includes('web_search'))
    assert.equal(baidu.calls.length, 0)
  })
  await check('设置接口要登录;读取只给尾 4 位,库里和事件里都没有明文', async () => {
    assert.equal((await settings.request('/', { method: 'PUT', body: JSON.stringify({ BAIDU_SEARCH_API_KEY: FAKE_KEY }) })).status, 401)
    await setKey(FAKE_KEY)
    const view = (await listOverrideViews()).find(item => item.key === 'BAIDU_SEARCH_API_KEY')!
    assert.deepEqual(view, { key: 'BAIDU_SEARCH_API_KEY', source: 'override', preview: '…0001' })
    assert(!JSON.stringify(await db.select().from(runtimeSettings)).includes(FAKE_KEY))
    assert(!JSON.stringify(await db.select().from(sessionEvents)).includes(FAKE_KEY))
  })
  await check('填好立即可用,清空就又看不到', async () => {
    assert((await toolNames()).includes('web_search'))
    await setKey('')
    assert(!(await toolNames()).includes('web_search'))
    await setKey(FAKE_KEY)
  })
  await check('查询按接口上限截断(汉字算 2 个),不留半截词', () => {
    assert.equal(fitQuery('  2027  仁寿半马 '), '2027 仁寿半马')
    assert.equal(fitQuery('马'.repeat(50)), '马'.repeat(36))
    const long = fitQuery('眉山仁寿半程马拉松 2027 21.0975公里 竞赛规程 赛道 路线 海拔 补给 关门时间 起点 终点 报名')
    assert([...long].reduce((sum, char) => sum + (char.charCodeAt(0) > 255 ? 2 : 1), 0) <= 72)
    assert('眉山仁寿半程马拉松 2027 21.0975公里 竞赛规程 赛道 路线 海拔 补给 关门时间 起点 终点 报名'.split(' ').includes(long.split(' ').at(-1)!))
  })
  await check('请求带上密钥和关键词;结果整理成标题、站点、日期、链接、片段', async () => {
    baidu.body = { request_id: 'r1', references: [news, { ...noise, type: 'image' }, { title: '坏链接', url: 'javascript:alert(1)' }] }
    const output = JSON.parse(await executeProviderTool('web_search', { query: '仁寿半马 哪天', recency: 'year' }))
    const call = baidu.calls.at(-1)!
    assert.equal(call.auth, `Bearer ${FAKE_KEY}`)
    assert.equal(call.body.messages[0].content, '仁寿半马 哪天')
    assert.equal(call.body.search_recency_filter, 'year')
    assert.equal(output.results.length, 1)
    assert.deepEqual({ ...output.results[0], excerpt: undefined }, { url: news.url, title: news.title, site: '知乎', date: today, excerpt: undefined })
    assert(output.results[0].excerpt.includes('2月28日'))
  })
  await check('出错说得清原因(包括 HTTP 200 的错误),不当成没搜到,不带出密钥', async () => {
    for (const [status, body, reason] of [
      [429, { code: 'QUOTA_USER_DAILY_FREE', message: 'x' }, /次数用完/], [429, { code: 'RATE_LIMIT_SEARCH_QPS' }, /太频繁/],
      [401, { code: 216003, message: 'Authentication error' }, /密钥无效/], [200, { code: 'InvalidArgument', message: 'bad' }, /InvalidArgument/],
    ] as const) {
      Object.assign(baidu, { status, body })
      const output = await executeProviderTool('web_search', { query: '仁寿半马' })
      assert.match(output, /没搜成/)
      assert.match(output, reason)
      assert(!output.includes(FAKE_KEY))
    }
    Object.assign(baidu, { status: 200, body: { references: [] } })
    assert.match(await executeProviderTool('web_search', { query: '仁寿半马' }), /没搜到不等于没有/)
    assert.deepEqual(await searchWeb('仁寿半马'), [])
  })
  await check('对话里真的搜:参数如实记录,查过就能说没找到', async () => {
    baidu.body = { references: [news] }
    replies.chat = [{ tool: 'web_search', args: { query: `${nextYear}无锡马拉松 日期` } }, '网上没找到无锡马拉松的日期。']
    const result = await chatWithPr({ message: '明年无锡马拉松是哪天' })
    assert.equal(result.answer, '网上没找到无锡马拉松的日期。')
    assert.deepEqual(result.warnings, [])
    assert.match(chatPrompts.at(-1)!, /换关键词真的再搜一次/)
    const rows = await listConversationMessages(result.threadId)
    assert.equal(rows.length, 2)
    const events = await db.select().from(sessionEvents)
    assert(events.some(event => event.type === 'tool.called' && event.payloadJson.includes(`${nextYear}无锡马拉松 日期`)))
  })

  // ── 查比赛日期走同一个搜索 ──
  const ask = '明年的眉山仁寿半马是什么时候'
  const [plan] = await saveRacePlans([{ name: '眉山仁寿半马', city: '眉山', raceDate: null, distanceMeters: 21097.5, status: 'needs_confirmation',
    evidence: { messageId: 'm1', messageCreatedAt: `${today}T02:00:00Z`, originalText: ask, quote: ask, source: 'user_text', imageUrl: null, dateText: null, dateReference: today } }])
  await check('没有密钥时查不到;填了密钥,旧的「没找到」作废,重新查', async () => {
    await setKey('')
    const old = await researchRacePlan(plan.id, {}, {
      search: async () => [{ url: 'https://baike.example.com' }], model: async () => { throw new Error('不该调用') },
      read: async url => ({ url, title: '仁寿县', text: noise.content, fetchedAt: '', authority: 'unverified' }),
    })
    assert.equal(old.status, 'unavailable')
    assert.equal(old.engine, 'bing')
    await setKey(FAKE_KEY)
    baidu.body = { references: [noise, news] }
    replies.date = JSON.stringify({ sources: [{ index: 0, raceDate: raceDay, quote: QUOTE }] })
    // 网页本身读不到(测试不联网),要靠搜索带回的原文片段
    await researchRacePlan(plan.id)
    const research = (await getRacePlan(plan.id))!.research!
    assert.equal(research.engine, 'baidu')
    assert.equal(lookedUpRaceDate(research), raceDay)
    assert.equal(research.sources[0].url, news.url)
    assert.equal(research.sources[0].authority, 'unverified')
    assert(!outside.includes('www.bing.com'))
  })
  await check('同一个搜索源查过的结果照常缓存', async () => {
    const before = baidu.calls.length
    await researchRacePlan(plan.id)
    assert.equal(baidu.calls.length, before)
  })

  // ── 聊天记录里的几处说错 ──
  const context = { hasHealth: true, hasMemoryOrHabit: true, doNotAssume: [], hasEnvironment: true, today }
  await check('追问「为啥查不到」时,也不能说官方还没公布', () => {
    const undated = { ...context, userMessage: '你为啥查不到呢？', raceLookupDone: true, raceSchedule: [{ name: '眉山仁寿半马', city: '眉山', date: null }] }
    assert.deepEqual(evaluateChatReply('大概率是官方日期还没在公开渠道发布。', undated).warnings, ['race_unpublished_claim'])
    assert.deepEqual(evaluateChatReply('我查不到不代表日期没公布。', undated).warnings, [])
    assert.deepEqual(evaluateChatReply('官方还没公布补给站位置。', { ...undated, raceSchedule: [{ name: '成都马拉松', city: '成都', date: raceDay }] }).warnings, [])
  })
  await check('下午不再安排今天上午的事', () => {
    const judge = (text: string, now: string) => evaluateChatReply(text, { ...context, now }).warnings
    assert.deepEqual(judge('- [ ] 上午能补觉就补半小时，再决定要不要练', '14:28'), ['time_of_day_mismatch'])
    assert.deepEqual(judge('- [ ] 上午能补觉就补半小时，再决定要不要练', '09:10'), [])
    for (const text of ['明天早上可以慢跑 20 分钟。', '你今天上午跑得不错。', '每天早上先称个重。']) assert.deepEqual(judge(text, '14:28'), [], text)
  })
  await check('恢复评级说中文', async () => {
    const { upsertHealthDailyMetric } = await import('../server/lib/pr/health')
    const { healthProvider } = await import('../server/lib/pr/providers/health')
    await upsertHealthDailyMetric({ date: today, sleepMinutes: 300, hrv: 64, source: 'test' })
    const block = (await healthProvider.load({ message: '', today, hasImage: false }))!
    const output = await executeProviderTool('query_health_daily', {})
    assert.match(block.lines[0], /恢复较差/)
    assert.equal(JSON.parse(output).days[0].recovery, RECOVERY_TEXT.poor)
    assert.doesNotMatch(block.lines.join() + output, /poor|okay|good|unknown/)
  })

  console.log(`\n全部通过:${checks} 项(TZ=${process.env.TZ ?? '系统默认'})`)
} finally {
  modelServer.stop(true)
  await rm(directory, { recursive: true, force: true })
}
process.exit(0)
