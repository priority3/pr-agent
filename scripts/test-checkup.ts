/**
 * 体检报告回归测试:读 PDF、判断高低、存取与删除、聊天里怎么用、回复检查。
 * 用法:bun run scripts/test-checkup.ts
 * 全程使用临时库 + 本机假模型服务,不联网。报告都是现造的,见 checkup-fixtures.ts。
 */
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { IDENTITY, makePdf, reportA, reportB } from './checkup-fixtures'

// ── 假模型:chat 里依次回放;给 tool 就发起一次工具调用 ──
type ChatReply = string | { tool: string; args: object }
const replies = { chat: ['好的'] as ChatReply[] }
const chatPrompts: string[] = []
/** 发给模型服务的一切,用来确认身份信息没有外传。 */
const sentToModel: string[] = []
// Reason: 仓库没装 bun 的类型包,只声明用到的这一点,不为测试脚本加依赖。
const { Bun } = globalThis as unknown as {
  Bun: { serve(options: { port: number; fetch(request: Request): Promise<Response> }): { port: number; stop(force: boolean): void } }
}
const modelServer = Bun.serve({
  port: 0,
  async fetch(request) {
    const body = await request.text()
    sentToModel.push(body)
    let reply: ChatReply = '{}'
    if (body.includes('你是 PR。正在跟你聊天')) {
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
const directory = await mkdtemp(path.join(tmpdir(), 'pr-checkup-test-'))
for (const key of Object.keys(process.env)) if (/^(ANTHROPIC|OPENAI|PR_|RUNPACEFLOW|TAVILY|HEALTH_|BAIDU|ADMIN|SETTINGS)/.test(key)) delete process.env[key]
Object.assign(process.env, {
  DATABASE_URL: `file:${directory}/test.db`, PR_PERSONA_LLM: 'off', SETTINGS_ENCRYPTION_KEY: 'local-test-encryption-key-0123456789',
  OPENAI_API_KEY: 'fake-key', OPENAI_BASE_URL: `http://127.0.0.1:${modelServer.port}/v1`, OPENAI_MODEL: 'fake-model',
})
delete process.env.DATABASE_AUTH_TOKEN

const { getActivitiesDb } = await import('../server/lib/db/client')
const { healthCheckups } = await import('../server/lib/db/schema')
const { chatWithPr } = await import('../server/lib/pr/chat')
const { createChatInvite, redeemChatInvite } = await import('../server/lib/pr/chat-access')
const { parseCheckup } = await import('../server/lib/pr/checkup-parse')
const { normalizeText, readPdfLines } = await import('../server/lib/pr/checkup-pdf')
const { describeExcess, judge, parseRange } = await import('../server/lib/pr/checkup-range')
const { listConversationMessages, listConversationThreads } = await import('../server/lib/pr/conversation-store')
const { evaluateChatReply } = await import('../server/lib/pr/evaluator')
const { executeProviderTool, loadContextBlocks } = await import('../server/lib/pr/providers/registry')
const { default: checkupRoutes } = await import('../server/routes/checkups')

let checks = 0
async function check(name: string, fn: () => void | Promise<void>) {
  await fn()
  checks++
  console.log(`PASS ${name}`)
}
const read = async (pdf: Uint8Array) => parseCheckup(await readPdfLines(pdf))
const query = async (keyword?: string) => JSON.parse(await executeProviderTool('query_checkup', { keyword }))
const block = async (checkupId?: string) =>
  (await loadContextBlocks({ message: '', today: '', hasImage: false, checkupId })).blocks.find(item => item.key === 'checkup')!
const leaked = (text: string) => Object.values(IDENTITY).filter(value => text.includes(value))

try {
  // ── 读 PDF ──
  await check('「部首」字符换回常用字,中文标点不动', () => {
    assert.equal(normalizeText('⾎红蛋⽩增⾼；⻓期、⻔诊（⻅附⻚）：⻝'), '血红蛋白增高；长期、门诊（见附页）：食')
  })
  await check('左对齐版式:跨页的表、折行的名字、折成几行的彩超描述都拼对', async () => {
    const report = await read(reportA())
    assert.equal(report.date, '2026-06-01', '认检查日期,不认报告日期')
    assert.deepEqual(report.items.map(item => [item.section, item.name, item.value, item.flag]), [
      ['血常规', '白细胞计数', '6.10', null], ['血常规', '血红蛋白', '121', 'low'], ['血常规', '血小板计数', '210', null],
      ['呼气实验室', '幽门螺杆菌检测（C14呼气试验）', '0.0', null],
      ['实验室检查', '总胆固醇', '7.80', 'high'], ['实验室检查', '尿蛋白', '弱阳性', 'abnormal'],
      ['实验室检查', '肌酐', '80', null], ['实验室检查', '空腹血葡萄糖', '4.90', null],
    ])
    assert.deepEqual(report.items[1], { section: '血常规', name: '血红蛋白', abbr: 'Hb', value: '121', unit: 'g/L', range: '130—175', flag: 'low' })
    assert.deepEqual(report.findings, [
      { section: '腹部彩超', name: '肝', text: '肝脏形态正常，回声稍增强，后方轻度衰减' },
      { section: '腹部彩超', name: '双肾', text: '双肾形态正常，实质回声正常，未见结石' },
    ])
    assert.deepEqual(report.conclusions, ['总胆固醇增高', '血红蛋白减低', '轻度脂肪肝', '右侧甲状腺结节'], '后面的章节标题不算')
  })
  await check('居中版式:别的表头叫法、箭头跟在数字后面、没有清单时取小结', async () => {
    const report = await read(reportB())
    assert.equal(report.date, '2025-06-03')
    assert.deepEqual(report.items.map(item => [item.name, item.abbr, item.value, item.flag]), [
      ['总胆固醇', 'TC', '6.20', 'high'], ['甘油三酯', 'TG', '1.10', null], ['高密度脂蛋白', null, '0.90', 'low'], ['同型半胱氨酸', null, '18.1', 'high'],
    ])
    assert.deepEqual(report.conclusions, ['血脂异常', '同型半胱氨酸偏高'])
  })
  await check('姓名、编号、电话、医生、机构都不进结果', async () => {
    assert.deepEqual(leaked(JSON.stringify([await read(reportA()), await read(reportB())])), [])
  })
  await check('每页同一高度都有表头时,表头不能当页眉去掉', async () => {
    const page = (name: string): Array<[number, number, number, string]> => [
      [60, 800, 8, '某某中心'], [60, 760, 10, '检查项目'], [200, 760, 10, '结果'], [300, 760, 10, '参考范围'],
      [60, 740, 10, name], [200, 740, 10, '5'], [300, 740, 10, '1-9'],
    ]
    const report = await read(makePdf([page('甲项'), page('乙项'), page('丙项'), page('丁项')]))
    assert.deepEqual(report.items.map(item => item.name), ['甲项', '乙项', '丙项', '丁项'])
  })
  await check('读不了的文件说清楚原因', async () => {
    await assert.rejects(read(makePdf([[]])), /扫描件/)
    await assert.rejects(read(new TextEncoder().encode('%PDF-1.4 不完整')), /打不开/)
    await assert.rejects(read(makePdf([[[60, 700, 10, '租房合同'], [60, 680, 10, '甲方乙方']]])), /没认出体检指标/)
  })

  // ── 高低 ──
  await check('参考范围的各种写法', () => {
    const cases: Array<[string | null, number | null, number | null]> = [
      ['3.5—9.50', 3.5, 9.5], ['3.5-9.5×10^9/L', 3.5, 9.5], ['0--49', 0, 49], ['(0.45 ~ 1.70)', 0.45, 1.7], ['3.9至6.1', 3.9, 6.1],
      ['<5.20', null, 5.2], ['≤ 5.2', null, 5.2], ['≥1.04', 1.04, null], ['-2.0-2.0', -2, 2],
    ]
    for (const [text, low, high] of cases) assert.deepEqual(parseRange(text), { low, high }, String(text))
    for (const text of [null, '', '阴性', '/']) assert.equal(parseRange(text), null)
  })
  await check('按范围算高低;没范围才信箭头;踩线不算异常', () => {
    assert.equal(judge('0.30', '0.10—0.30', null), null)
    assert.equal(judge('5.0', '3—6', '↑'), null, '范围算得出来就不信箭头')
    assert.equal(judge('5.0 ↑', null, null), 'high')
    assert.equal(judge('5.0', null, 'L'), 'low')
    assert.equal(judge('阴性', '阴性', null), null)
    assert.equal(judge('阳性(+)', '阴性', null), 'abnormal')
    assert.equal(judge('阳性', '阳性', null), null, '参考值本来就是阳性的不算')
    assert.equal(judge('淡黄色', '黄色', null), null)
  })
  await check('超出多少说人话:刚过线和高很多要分得出来', () => {
    assert.equal(describeExcess('7.80', '0—5.20', 'high'), '高出上限 50%')
    assert.equal(describeExcess('5.25', '0—5.20', 'high'), '刚过上限')
    assert.equal(describeExcess('65', '130—175', 'low'), '低于下限 50%')
    assert.equal(describeExcess('18.1', null, 'high'), '偏高')
    assert.equal(describeExcess('6', '1—9', null), null)
  })

  // ── 没有报告时 ──
  await check('还没传过:告诉 PR 怎么让他传,查询也如实说没有', async () => {
    assert.match((await block()).lines.join('\n'), /还没有.*「＋」.*体检报告/)
    assert.deepEqual((await query('胆固醇')).reports, [])
  })

  // ── 接口 ──
  const invite = await createChatInvite('test')
  const redeemed = await redeemChatInvite(invite.token)
  assert(redeemed.ok)
  const headers = { Authorization: `Bearer ${redeemed.grant.token}` }
  const upload = (bytes: Uint8Array, auth: Record<string, string> = headers) => {
    const form = new FormData()
    form.append('file', new File([bytes as BlobPart], '报告.pdf'))
    return checkupRoutes.request('/', { method: 'POST', headers: auth, body: form })
  }
  let latest = ''
  await check('没有令牌:上传、查看、删除都拦住', async () => {
    assert.equal((await upload(reportA(), {})).status, 401)
    for (const method of ['GET', 'DELETE']) assert.equal((await checkupRoutes.request('/x', { method })).status, 401)
  })
  await check('上传后返回结果;同一份再传还是一条', async () => {
    const first = await (await upload(reportA())).json()
    latest = first.id
    assert.equal(first.total, 10)
    assert.deepEqual(first.outOfRange.map((item: { name: string; note: string; serious: boolean }) => [item.name, item.note, item.serious]),
      [['总胆固醇', '高出上限 50%', true], ['血红蛋白', '低于下限 7%', false], ['尿蛋白', '异常', false]], '超得多的在前')
    assert.equal((await (await upload(reportA())).json()).id, latest)
    assert.equal((await (await upload(reportB())).json()).date, '2025-06-03')
    const { checkups } = await (await checkupRoutes.request('/', { headers })).json()
    assert.deepEqual(checkups.map((item: { date: string; outOfRange: number }) => [item.date, item.outOfRange]), [['2026-06-01', 3], ['2025-06-03', 3]], '按体检日期从新到旧')
  })
  await check('库里没有身份信息', async () => {
    const stored = await (await getActivitiesDb()).select().from(healthCheckups)
    assert.equal(stored.length, 2)
    assert.deepEqual(leaked(JSON.stringify(stored)), [])
  })
  await check('不是 PDF、没带文件、读不出指标:都给能看懂的话', async () => {
    const text = await upload(new TextEncoder().encode('hello'))
    assert.deepEqual([text.status, (await text.json()).error], [400, '只支持 PDF'])
    assert.equal((await checkupRoutes.request('/', { method: 'POST', headers, body: new FormData() })).status, 400)
    const scan = await upload(makePdf([[]]))
    assert.equal(scan.status, 422)
    assert.match((await scan.json()).error, /扫描件/)
  })

  // ── 聊天 ──
  const good = '最该在意的是总胆固醇 7.80，参考上限 5.20。这不是诊断，近期挂个心内科看看。'
  await check('发来报告:这条消息记着是哪份,PR 看得到指标和上次的变化', async () => {
    replies.chat = [good]
    const result = await chatWithPr({ message: '', checkupId: latest })
    assert.equal(result.answer, good)
    assert.deepEqual(result.warnings, [])
    const prompt = chatPrompts.at(-1)!
    assert.match(prompt, /他这条消息发来的：2026-06-01/)
    assert.match(prompt, /总胆固醇 7\.80 mmol\/L，参考 0\.00—5\.20，高出上限 50%（上次 2025-06-03：6\.20）/)
    assert.match(prompt, /发来一份体检报告/)
    assert(!prompt.includes('空腹血葡萄糖'), '正常的项目不常驻')
    const [, mine] = await listConversationMessages(result.threadId!)
    assert.deepEqual([mine.role, mine.content, mine.checkupId, mine.imageUrl], ['user', '[体检报告]', latest, null])
    assert.equal((await listConversationThreads()).find(thread => thread.id === result.threadId)?.title, '体检报告')
  })
  await check('平时聊天:背景里带着超出范围的几项,但提醒别硬扯', async () => {
    replies.chat = ['行，明天轻松跑。']
    const result = await chatWithPr({ message: '明天跑多少合适' })
    assert.deepEqual(result.warnings, [])
    assert.match(chatPrompts.at(-1)!, /最近一次：2026-06-01/)
    assert.match(chatPrompts.at(-1)!, /不相关就别提/)
  })
  await check('刚发来却漏讲最严重的、不劝看医生:打回重写', async () => {
    replies.chat = ['整体不错，继续保持。', good]
    const before = chatPrompts.length
    const result = await chatWithPr({ message: '帮我看看', checkupId: latest })
    assert.equal(chatPrompts.length, before + 2)
    assert.match(chatPrompts.at(-1)!, /checkup_item_missed/)
    assert.match(chatPrompts.at(-1)!, /checkup_no_doctor/)
    assert.equal(result.answer, good)
  })
  await check('口头少说个「总」「血清」不算漏讲', () => {
    const facts = { hasHealth: false, hasMemoryOrHabit: false, doNotAssume: [], hasEnvironment: false }
    const warn = (line: string, name: string) => evaluateChatReply(line, { ...facts, checkup: { justSent: true, serious: [name] } }).warnings
    assert.deepEqual(warn('胆固醇涨得不少，去医院看看', '总胆固醇'), [])
    assert.deepEqual(warn('尿酸偏高，去医院看看', '血清尿酸'), [])
    assert.deepEqual(warn('整体还行，去医院看看', '总胆固醇'), ['checkup_item_missed'])
  })
  await check('守边界的话不算越界,真下诊断还是拦', () => {
    const facts = { hasHealth: false, hasMemoryOrHabit: false, doNotAssume: [], hasEnvironment: false }
    for (const line of ['我这不是诊断，去医院看看', '让医生诊断一下更稳', '我不下诊断']) assert.deepEqual(evaluateChatReply(line, facts).warnings, [], line)
    assert.deepEqual(evaluateChatReply('诊断是高脂血症，开个处方', facts).warnings, ['medical_risk_language'])
  })
  await check('查具体项目:按名字、缩写、科室都行,多份能看变化', async () => {
    assert.deepEqual((await query('胆固醇')).reports.map((report: { date: string; items: string[] }) => [report.date, report.items[0]]), [
      ['2026-06-01', '总胆固醇 7.80 mmol/L，参考 0.00—5.20，高出上限 50%'], ['2025-06-03', '总胆固醇 6.20 mmol/L，参考 <5.20，高出上限 19%'],
    ])
    assert.equal((await query('fbg')).reports[0].items[0], '空腹血葡萄糖 4.90 mmol/L，参考 3.90—6.10')
    assert.equal((await query('彩超')).reports[0].findings.length, 2)
  })
  await check('名字对不上(问「肾功能」):给最近一份的全部,让模型自己挑', async () => {
    const result = await query('肾功能')
    assert.match(result.note, /没有直接叫「肾功能」/)
    assert.equal(result.reports.length, 1)
    assert(result.reports[0].items.some((line: string) => line.startsWith('肌酐 80')))
    assert.equal((await query()).note, undefined)
  })
  await check('模型能自己调用查询工具', async () => {
    replies.chat = [{ tool: 'query_checkup', args: { keyword: '肌酐' } }, '肌酐 80，在范围里。']
    const result = await chatWithPr({ message: '我肌酐多少' })
    assert.equal(result.answer, '肌酐 80，在范围里。')
    assert.match(chatPrompts.at(-1)!, /肌酐 80 μmol\/L，参考 57—97/)
  })
  await check('发给模型的内容里没有身份信息', () => {
    assert(sentToModel.length > 5)
    assert.deepEqual(leaked(sentToModel.join('\n')), [])
  })

  // ── 删除 ──
  await check('删掉之后:查不到、不再参考,旧消息还能打开', async () => {
    assert.equal((await checkupRoutes.request(`/${latest}`, { headers })).status, 200)
    assert.equal((await checkupRoutes.request(`/${latest}`, { method: 'DELETE', headers })).status, 200)
    for (const method of ['GET', 'DELETE']) assert.equal((await checkupRoutes.request(`/${latest}`, { method, headers })).status, 404)
    assert.match((await block()).lines[0], /最近一次：2025-06-03/)
    // 那条消息还指着已删的报告:退回最近一份,不报错,也不当成「刚发来」
    assert.match((await block(latest)).lines[0], /最近一次：2025-06-03/)
  })

  console.log(`\n${checks} 项通过`)
} finally {
  modelServer.stop(true)
  await rm(directory, { recursive: true, force: true })
}
// Reason: 后台任务(记忆蒸馏等)可能还挂着句柄,测试结束后直接退出。
process.exit(0)
