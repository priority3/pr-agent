/**
 * 聊天里的路线图回归测试:坐标转换、里程与分段、找哪一次、挂图与落库、取轨迹接口、评审口径、画框与点选计算。
 * 用法:bun run scripts/test-route-map.ts
 * 全程使用临时库 + 本机假模型服务,不联网。用到的坐标是公开样例,不是真实轨迹。
 */
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

// ── 假模型:chat 里依次回放;给 tool 就发起一次工具调用 ──
type ChatReply = string | { tool: string; args: object }
const replies = { chat: ['好的'] as ChatReply[] }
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
const realFetch = globalThis.fetch
globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : String(input))
  return url.hostname === '127.0.0.1' ? realFetch(input, init) : Promise.reject(new Error('测试不联网'))
}) as typeof fetch

// 先覆盖环境再加载业务模块(它们在加载期就读 env)
const directory = await mkdtemp(path.join(tmpdir(), 'pr-route-test-'))
for (const key of Object.keys(process.env)) if (/^(ANTHROPIC|OPENAI|PR_|RUNPACEFLOW|TAVILY|HEALTH_|BAIDU|ADMIN|SETTINGS)/.test(key)) delete process.env[key]
Object.assign(process.env, {
  DATABASE_URL: `file:${directory}/test.db`, PR_PERSONA_LLM: 'off', SETTINGS_ENCRYPTION_KEY: 'local-test-encryption-key-0123456789',
  OPENAI_API_KEY: 'fake-key', OPENAI_BASE_URL: `http://127.0.0.1:${modelServer.port}/v1`, OPENAI_MODEL: 'fake-model',
})
delete process.env.DATABASE_AUTH_TOKEN

const { getActivitiesDb } = await import('../server/lib/db/client')
const { activities, splits } = await import('../server/lib/db/schema')
const { chatWithPr } = await import('../server/lib/pr/chat')
const { createChatInvite, redeemChatInvite } = await import('../server/lib/pr/chat-access')
const { buildChatHistory } = await import('../server/lib/pr/chat-history')
const { runInChatTurn } = await import('../server/lib/pr/chat-turn')
const { listConversationMessages } = await import('../server/lib/pr/conversation-store')
const { evaluateChatReply } = await import('../server/lib/pr/evaluator')
const { gcj02ToWgs84, wgs84ToGcj02 } = await import('../server/lib/pr/gcj02')
const { executeProviderTool } = await import('../server/lib/pr/providers/registry')
const { buildTrack, getActivityRoute } = await import('../server/lib/pr/route-map')
const { shanghaiDate, shiftDate } = await import('../server/lib/pr/shanghai-time')
const { calculateDistance } = await import('../server/lib/utils')
const { default: prData } = await import('../server/routes/pr-data')
const { fitCamera, place, project } = await import('../client/pr/route-view')
const { barHeights, buildSegments, describeSegment, kilometerMarks, locateSegment, sliceLine } = await import('../client/pr/route-segments')

let checks = 0
async function check(name: string, fn: () => void | Promise<void>) {
  await fn()
  checks++
  console.log(`PASS ${name}`)
}

const today = shanghaiDate()
const day = (ago: number) => shiftDate(today, -ago)
const meters = (a: { lat: number; lng: number }, b: { lat: number; lng: number }) =>
  calculateDistance({ lat: a.lat, lon: a.lng }, { lat: b.lat, lon: b.lng })

/** 公开的转换样例(上海、深圳、北京),来自 eviltransform 的测试数据。 */
const SAMPLES = [
  { wgs: { lat: 31.1774276, lng: 121.5272106 }, gcj: { lat: 31.17530398364597, lng: 121.531541859215 } },
  { wgs: { lat: 22.543847, lng: 113.912316 }, gcj: { lat: 22.540796131694766, lng: 113.9171764808363 } },
  { wgs: { lat: 39.911954, lng: 116.377817 }, gcj: { lat: 39.91334545536069, lng: 116.38404722455657 } },
]
/** 北京那个样例点附近的一小段,Keep 存的是加偏后的坐标。 */
const BEIJING = SAMPLES[2]
const TRACK = Array.from({ length: 40 }, (_, i): [number, number] => [BEIJING.gcj.lat + i * 0.0003, BEIJING.gcj.lng + (i % 7) * 0.0002])

/** 只有抽稀坐标、没有完整轨迹时的取点。 */
const thinned = (raw: string | null, source: string) => buildTrack(null, raw, source).points
/** 往正北走的完整轨迹:每个点隔 10 米左右,左右来回晃,抽稀后会明显变短。 */
const wiggle = (count: number) => Array.from({ length: count }, (_, i): [number, number] => [30 + i * 0.00008, 104 + (i % 2) * 0.00005])
const toGpx = (points: Array<[number, number]>) => `<gpx><trk><trkseg>${points.map(([lat, lng]) => `<trkpt lat="${lat}" lon="${lng}"><ele>1</ele></trkpt>`).join('')}</trkseg></trk></gpx>`

const activity = (id: string, ago: number, extra: Partial<typeof activities.$inferInsert> = {}) => {
  const startTime = new Date(Date.parse(`${day(ago)}T18:30:00+08:00`))
  return {
    id, title: '户外跑步', type: 'running', source: 'keep', sourceId: id, startTime, endTime: new Date(startTime.getTime() + 1_080_000),
    duration: 1080, distance: 2652, averagePace: 407, routeCoordinates: JSON.stringify(TRACK), ...extra,
  }
}
const newTurn = () => ({ runId: 'r', threadId: 't', watchRegistered: false, routeActivityIds: [] as string[] })
const show = async (input: unknown, turn = newTurn()) => ({ turn, output: JSON.parse(await runInChatTurn(turn, () => executeProviderTool('show_route_map', input))) })

try {
  const db = await getActivitiesDb()

  // ── 坐标 ──
  await check('国内加偏坐标转回国际坐标:和公开样例差不到 1 米,来回转不走样', () => {
    for (const { wgs, gcj } of SAMPLES) {
      assert(meters(wgs84ToGcj02(wgs), gcj) < 1)
      assert(meters(gcj02ToWgs84(gcj), wgs) < 1)
      assert(meters(wgs, gcj) > 300, '不转的话会偏几百米')
    }
  })
  await check('境外坐标原样返回', () => {
    const paris = { lat: 48.8584, lng: 2.2945 }
    assert.deepEqual(gcj02ToWgs84(paris), paris)
  })
  await check('只有 Keep 的要转,Strava 的不动;坏数据、没定上位的 (0,0) 跳过', () => {
    const raw = JSON.stringify([[BEIJING.gcj.lat, BEIJING.gcj.lng], [0, 0], [91, 10], ['a', 1], null, [1]])
    const keep = thinned(raw, 'keep')
    assert.equal(keep.length, 1)
    assert(meters({ lat: keep[0][0], lng: keep[0][1] }, BEIJING.wgs) < 1)
    const strava = thinned(raw, 'strava')
    assert(meters({ lat: strava[0][0], lng: strava[0][1] }, BEIJING.gcj) < 1)
    for (const bad of [null, '', '{', '{}', '[]']) assert.deepEqual(thinned(bad, 'keep'), [])
  })

  await check('里程按完整轨迹累加,不受抽稀影响;点数有上限,首尾都在', () => {
    const full = wiggle(4001)
    const real = full.reduce((sum, [lat, lng], i) => (i ? sum + meters({ lat: full[i - 1][0], lng: full[i - 1][1] }, { lat, lng }) : 0), 0)
    const track = buildTrack(toGpx(full), JSON.stringify(full.slice(0, 5)), 'strava')
    assert(track.points.length <= 1501 && track.points.length > 1000)
    assert.equal(track.along.length, track.points.length)
    assert(Math.abs(track.along.at(-1)! - real) < 1, `${track.along.at(-1)} 对不上 ${real}`)
    assert.deepEqual([track.points[0], track.points.at(-1)], [full[0], full.at(-1)])
    // 直接拿抽稀后的点量,会比真实里程短一截:这正是要避免的
    const short = track.points.reduce((sum, [lat, lng], i) => (i ? sum + meters({ lat: track.points[i - 1][0], lng: track.points[i - 1][1] }, { lat, lng }) : 0), 0)
    assert(real - short > real * 0.05)
  })
  await check('完整轨迹里的坏点跳过;Keep 的一样要转坐标', () => {
    const gpx = toGpx([[0, 0], [BEIJING.gcj.lat, BEIJING.gcj.lng], [95, 1], [BEIJING.gcj.lat + 0.001, BEIJING.gcj.lng]])
    const { points, along } = buildTrack(gpx, null, 'keep')
    assert.equal(points.length, 2)
    assert(meters({ lat: points[0][0], lng: points[0][1] }, BEIJING.wgs) < 1)
    assert(Math.abs(along[1] - 111) < 2)
    assert.deepEqual(buildTrack('不是轨迹', null, 'keep'), { points: [], along: [] })
  })

  // ── 分段与点选(纯计算) ──
  const along = Array.from({ length: 36 }, (_, i) => i * 100) // 3.5 公里,每 100 米一个点
  const line = along.map((value): [number, number] => [value / 10, 50]) // 从左到右一条直线,1 公里 = 100 像素
  const splitOf = (kilometer: number, pace: number, distance = 1000, heartRate: number | null = null) => ({ kilometer, pace, distance, heartRate })
  const three = [splitOf(1, 400), splitOf(2, 360, 1000, 150), splitOf(3, 480)]
  await check('切段:首尾相接,剩下的零头单独一段;不到 100 米就并进前一公里', () => {
    const segments = buildSegments({ along, splits: three })
    assert.deepEqual(segments.map(({ kilometer, from, to }) => [kilometer, from, to]), [[1, 0, 1000], [2, 1000, 2000], [3, 2000, 3000], [null, 3000, 3500]])
    assert.equal(segments[3].pace, null)
    assert.equal(buildSegments({ along: along.slice(0, 31).concat(3060), splits: three }).at(-1)!.to, 3060)
    // 没有分段、只有一段、分段比轨迹还长,都不能出错
    assert.deepEqual(buildSegments({ along, splits: [] }), [])
    assert.deepEqual(buildSegments({ along: [0, 500, 1040], splits: three.slice(0, 1) }), [])
    assert.deepEqual(buildSegments({ along: along.slice(0, 16), splits: three }).map(segment => segment.to), [1000, 1500])
  })
  await check('截出的那段两头正好在公里处;点哪儿就是哪一段', () => {
    assert.deepEqual([sliceLine(line, along, 950, 2050)[0], sliceLine(line, along, 950, 2050).at(-1)], [[95, 50], [205, 50]])
    const segments = buildSegments({ along, splits: three })
    assert.deepEqual(locateSegment(line, along, segments, [150, 58]), { index: 1, distance: 8 })
    assert.equal(locateSegment(line, along, segments, [340, 50])!.index, 3)
    assert.equal(locateSegment(line, along, segments, [-30, 50])!.index, 0)
    assert.equal(locateSegment(line, along, [], [150, 50]), null)
  })
  await check('公里标:太密就隔几公里标一个,放大后变密,不和起终点、彼此重叠', () => {
    const long = Array.from({ length: 211 }, (_, i) => i * 100)
    const segments = buildSegments({ along: long, splits: Array.from({ length: 21 }, (_, i) => splitOf(i + 1, 400 + i)) })
    const kilometers = (pixelsPerKm: number, width = 9999) => kilometerMarks(long.map(value => [(value / 1000) * pixelsPerKm, 0]), long, segments, width, 300).map(mark => mark.kilometer)
    assert.deepEqual(kilometers(15), [5, 10, 15]) // 第 20 公里离终点只有 15 像素,让给终点
    assert.deepEqual(kilometers(30), [5, 10, 15, 20])
    assert.deepEqual(kilometers(100, 850), [1, 2, 3, 4, 5, 6, 7, 8]) // 放大后每公里都标,画面外的不画
    assert.deepEqual(kilometers(100), [5, 10, 15, 20]) // 一屏标 20 个太挤
    // 折返跑:回程和去程叠在一起,只标一遍
    const back = long.map((value): [number, number] => [Math.min(value, 21_000 - value) / 10, 0])
    const marks = kilometerMarks(back, long, segments, 9999, 300)
    assert(marks.length > 0 && marks.length <= 12)
    assert(marks.every((mark, i) => marks.slice(0, i).every(other => Math.hypot(other.at[0] - mark.at[0], other.at[1] - mark.at[1]) >= 20)))
  })
  await check('柱子越快越高,定位跳点封顶,没配速的为 0', () => {
    const heights = barHeights(buildSegments({ along, splits: three }))
    assert.deepEqual(heights.map(value => Number(value.toFixed(2))), [0.9, 1, 0.75, 0])
    const spiked = barHeights([400, 400, 400, 40].map((pace, i) => ({ kilometer: i + 1, pace, heartRate: null, from: i, to: i + 1 })))
    assert.deepEqual(spiked.map(value => Number(value.toFixed(3))), [0.625, 0.625, 0.625, 1])
  })
  await check('说明文字:和平均比快慢;骑行说时速;零头如实说没有', () => {
    const run = { id: 'x', type: 'running', startTime: '', distance: 3500, duration: 1400, averagePace: 410 }
    const [first, second, third, tail] = buildSegments({ along, splits: three })
    assert.deepEqual(describeSegment(first, run), { title: '第 1 公里', detail: `6'40" · 比平均快 10 秒` })
    assert.equal(describeSegment(second, run).detail, `6'00" · 比平均快 50 秒 · 心率 150`)
    assert.equal(describeSegment(third, run).detail, `8'00" · 比平均慢 1 分 10 秒`)
    assert.equal(describeSegment(third, { ...run, averagePace: 478 }).detail, `8'00" · 和平均差不多`)
    assert.equal(describeSegment(third, { ...run, averagePace: 420 }).detail, `8'00" · 比平均慢 1 分钟`)
    assert.equal(describeSegment(third, { ...run, averagePace: null }).detail, `8'00"`)
    assert.equal(describeSegment({ ...third, pace: 180 }, { ...run, type: 'cycling' }).detail, '20.0 公里/时')
    assert.deepEqual(describeSegment(tail, run), { title: '最后不到 1 公里', detail: '这段没有单独的配速' })
  })

  // ── 找哪一次 ──
  await check('一条记录都没有时如实说', async () => {
    const { output, turn } = await show({ type: 'running' })
    assert.match(output.note, /没有这类运动记录/)
    assert.deepEqual(turn.routeActivityIds, [])
  })
  await db.insert(activities).values([
    activity('indoor', 1, { title: '室内跑步', isIndoor: true, routeCoordinates: null }),
    activity('run-new', 3), activity('ride', 2, { type: 'cycling', source: 'strava', title: 'Night Ride', distance: 30_000, averagePace: null }),
    activity('run-am', 9, { startTime: new Date(Date.parse(`${day(9)}T07:00:00+08:00`)) }), activity('run-pm', 9),
  ])
  await check('不传日期 = 最近一次;按类型找', async () => {
    const { output, turn } = await show({ type: 'cycling' })
    assert.deepEqual(turn.routeActivityIds, ['ride'])
    assert.equal(output.shown[0].date, day(2))
  })
  await check('最近一次在室内:说没有轨迹,并指出最近哪次有,不擅自拿别的顶替', async () => {
    const { output, turn } = await show({ type: 'running' })
    assert.deepEqual(turn.routeActivityIds, [])
    assert.match(output.note, /没有轨迹/)
    assert.equal(output.noRoute[0].date, day(1))
    assert.equal(output.latestWithRoute.date, day(3))
  })
  await check('指定日期:那天跑了两次就两张;那天没跑就说没有', async () => {
    const twice = await show({ date: day(9), type: 'running' })
    assert.deepEqual(twice.turn.routeActivityIds.sort(), ['run-am', 'run-pm'])
    assert.match((await show({ date: day(20) })).output.note, /那天没有/)
  })
  await check('参数不对给说法;重复调不会挂两张;不在对话里就不说已经显示', async () => {
    assert.match((await show({ date: '12月2日' })).output.error, /YYYY-MM-DD/)
    const turn = newTurn()
    await show({ date: day(3) }, turn)
    await show({ date: day(3) }, turn)
    assert.deepEqual(turn.routeActivityIds, ['run-new'])
    assert.match(await executeProviderTool('show_route_map', { date: day(3) }), /没法显示/)
  })
  await check('坐标不进模型:工具结果里没有经纬度;查记录时会说有没有路线图', async () => {
    const { output } = await show({ date: day(3) })
    assert.doesNotMatch(JSON.stringify(output), /39\.9|116\.3/)
    const list = JSON.parse(await executeProviderTool('query_activities', { type: 'running', limit: 5 }))
    assert.deepEqual(list.activities.map((item: { hasRoute: boolean }) => item.hasRoute), [false, true, true, true])
    assert.doesNotMatch(JSON.stringify(list), /39\.9|116\.3/)
  })

  // ── 整轮对话 ──
  let threadId = ''
  await check('聊天里要路线图:回复带上图,重开会话还在,全程没有坐标发给模型', async () => {
    replies.chat = [{ tool: 'show_route_map', args: { date: day(3), type: 'running' } }, '喏，路线图在下面。']
    const result = await chatWithPr({ message: '给我上次跑步的路线图' })
    threadId = result.threadId
    assert.deepEqual(result.routeActivityIds, ['run-new'])
    assert.deepEqual(result.warnings, [])
    const messages = await listConversationMessages(threadId)
    assert.deepEqual(messages.find(message => message.role === 'assistant')!.routeActivityIds, ['run-new'])
    assert.deepEqual(messages.find(message => message.role === 'user')!.routeActivityIds, [])
    assert(chatPrompts.every(prompt => !/39\.91|116\.38/.test(prompt)))
  })
  await check('没查就说没有轨迹(线上原话):打回重写,重写时真的去查并挂上', async () => {
    const before = chatPrompts.length
    replies.chat = [
      `我这儿拿不到路线图：${day(3)} 那次跑步只同步到了数据，没有轨迹。`,
      { tool: 'show_route_map', args: { date: day(3) } }, '刚才说错了，图在下面。',
    ]
    const result = await chatWithPr({ message: '给我上次跑步的路线图', threadId })
    assert.equal(chatPrompts.length, before + 3)
    assert.match(chatPrompts[before + 1], /先调 show_route_map/)
    assert.equal(result.answer, '刚才说错了，图在下面。')
    assert.deepEqual(result.routeActivityIds, ['run-new'])
    assert.deepEqual(result.warnings, [])
  })
  await check('普通聊天不挂图;再要一次会重新挂,不当成「查过了」', async () => {
    replies.chat = ['挺好的。']
    assert.deepEqual((await chatWithPr({ message: '今天吃什么好', threadId })).routeActivityIds, [])
    const now = new Date()
    const { priorToolCalls } = buildChatHistory([{
      role: 'assistant', content: '图在下面', createdAt: now,
      contextJson: JSON.stringify({ toolCalls: [{ name: 'show_route_map', input: {}, resultPreview: '已显示' }] }),
    }], now)
    assert.deepEqual(priorToolCalls, [])
  })

  // ── 评审 ──
  await check('评审:没查就否认、挂了还否认、没挂却说挂了,都打回;正常的话放行', () => {
    const context = { hasHealth: true, hasMemoryOrHabit: true, doNotAssume: [], hasEnvironment: true, userMessage: '给我上次跑步的路线图' }
    const judge = (text: string, routeMap: 'shown' | 'none' | 'not_called', userMessage = context.userMessage) =>
      evaluateChatReply(text, { ...context, userMessage, routeMap }).warnings
    for (const text of ['那次只同步到了数据，没有轨迹。', '轨迹得在手表里看，我这边画不出路线。', '路线图我给不了你。'])
      assert.deepEqual(judge(text, 'not_called'), ['route_lookup_skipped'], text)
    assert.deepEqual(judge('我这边拿不到路线图。', 'shown'), ['route_map_denied'])
    assert.deepEqual(judge('路线图在下面。', 'not_called'), ['route_map_missing'])
    assert.deepEqual(judge('这次在室内跑的，没有轨迹。', 'none'), [])
    assert.deepEqual(judge('图在下面，你绕了一圈回到起点。', 'shown'), [])
    assert.deepEqual(judge('附近没有更平的路线了，去公园吧。', 'not_called', '推荐条路线呗'), [])
    assert.deepEqual(judge('今天没有安排，歇着吧。', 'not_called', '今天练什么'), [])
  })

  // ── 接口 ──
  await check('取轨迹接口:要登录;给国际坐标;没有轨迹或没这条记录返回 404', async () => {
    assert.equal((await prData.request('/records/run-new/route')).status, 401)
    const invite = await createChatInvite('test')
    const redeemed = await redeemChatInvite(invite.token)
    assert(redeemed.ok)
    const get = (id: string) => prData.request(`/records/${id}/route`, { headers: { authorization: `Bearer ${redeemed.grant.token}` } })
    const body = await (await get('run-new')).json() as NonNullable<Awaited<ReturnType<typeof getActivityRoute>>>
    assert.equal(body.points.length, TRACK.length)
    assert(meters({ lat: body.points[0][0], lng: body.points[0][1] }, BEIJING.wgs) < 1)
    assert.deepEqual(Object.keys(body.activity).sort(), ['averagePace', 'distance', 'duration', 'id', 'startTime', 'type'])
    assert.deepEqual([body.along.length, body.along[0], body.splits], [TRACK.length, 0, []])
    assert.equal((await get('indoor')).status, 404)
    assert.equal((await get('nope')).status, 404)
  })

  await check('接口带上每公里分段;配速全一样说明是拿平均值填的,不给', async () => {
    const row = (id: string, activityId: string, kilometer: number, pace: number) =>
      ({ id, activityId, kilometer, pace, duration: Math.round(pace), distance: 1000, averageHeartRate: kilometer === 1 ? 150 : null })
    await db.insert(splits).values([row('s2', 'run-am', 2, 390), row('s1', 'run-am', 1, 420), row('s3', 'run-pm', 1, 400), row('s4', 'run-pm', 2, 400)])
    assert.deepEqual((await getActivityRoute('run-am'))!.splits, [
      { kilometer: 1, distance: 1000, pace: 420, heartRate: 150 }, { kilometer: 2, distance: 1000, pace: 390, heartRate: null },
    ])
    assert.deepEqual((await getActivityRoute('run-pm'))!.splits, [])
  })

  // ── 画框 ──
  await check('路线完整落在画框里、居中,底图用的中心点和缩放与路线一致', () => {
    const shapes: Array<Array<[number, number]>> = [
      thinned(JSON.stringify(TRACK), 'keep'),
      [[30, 104], [30.5, 104.02]], [[30, 104], [30.01, 105]], [[30, 104], [30, 104]], [[-33.86, 151.2], [-33.9, 151.25]],
    ]
    for (const points of shapes) for (const [width, height] of [[343, 220], [680, 340], [300, 220]]) {
      const world = points.map(project)
      const view = { ...fitCamera(world, width, height), width, height }
      const xy = place(world, view)
      assert.equal(xy.length, points.length)
      for (const [x, y] of xy) assert(x >= 27 && x <= width - 27 && y >= 27 && y <= height - 27, `${x},${y} 出框 ${width}x${height}`)
      const middle = (index: number) => (Math.min(...xy.map(p => p[index])) + Math.max(...xy.map(p => p[index]))) / 2
      assert(Math.abs(middle(0) - width / 2) < 1 && Math.abs(middle(1) - height / 2) < 1)
      // 按地图库的比例尺(赤道周长 / 512 / 2^缩放 × cos 纬度)反推第一个点离中心多少米,要和真实距离对得上
      const metersPerPixel = (40_075_017 / 512 / 2 ** view.zoom) * Math.cos((view.center[1] * Math.PI) / 180)
      const drawn = Math.hypot(xy[0][0] - width / 2, xy[0][1] - height / 2) * metersPerPixel
      const real = meters({ lat: points[0][0], lng: points[0][1] }, { lat: view.center[1], lng: view.center[0] })
      assert(Math.abs(drawn - real) <= Math.max(5, real * 0.01), `画出来 ${drawn} 米,实际 ${real} 米`)
    }
  })

  console.log(`\n${checks} 项通过`)
} finally {
  modelServer.stop(true)
  await rm(directory, { recursive: true, force: true })
}
// Reason: 后台任务(记忆蒸馏等)可能还挂着句柄,测试结束后直接退出。
process.exit(0)
