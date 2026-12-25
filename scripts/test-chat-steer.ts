/**
 * 插话测试:PR 正在想、正在写、正在查数据、还没开始、已经答完时补一句,分别怎样。
 * 用法:bun run scripts/test-chat-steer.ts
 * 全程临时库 + 本机假模型服务,不联网。
 */
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

// ── 假模型:每次请求按剧本一段一段往外吐,能看到对方有没有提前挂断 ──
type Step = { think?: string; say?: string; tool?: string; wait?: number }
interface Seen { messages: string; cut: boolean; done: boolean }
let script: Step[][] = []
let requests: Seen[] = []
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
// Reason: 仓库没装 bun 的类型包,只声明用到的这一点,不为测试脚本加依赖。
const { Bun } = globalThis as unknown as {
  Bun: { serve(options: { port: number; fetch(request: Request): Promise<Response> }): { port: number; stop(force: boolean): void } }
}
const modelServer = Bun.serve({
  port: 0,
  async fetch(request) {
    const body = JSON.parse(await request.text())
    const text = JSON.stringify(body.messages)
    const chat = text.includes('你是 PR。正在跟你聊天') || text.includes('测试专用')
    const seen: Seen = { messages: text, cut: false, done: false }
    if (chat) requests.push(seen)
    const steps = chat ? script.shift() ?? [{ say: '好的' }] : [{ say: '{}' }]
    const encoder = new TextEncoder()
    const chunk = (delta: object, finish: string | null) =>
      encoder.encode(`data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', created: 1, model: 'fake', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`)
    return new Response(new ReadableStream({
      async start(controller) {
        try {
          controller.enqueue(chunk({ role: 'assistant', content: '' }, null))
          for (const step of steps) {
            if (step.wait) await sleep(step.wait)
            if (seen.cut) return
            if (step.think) controller.enqueue(chunk({ reasoning_content: step.think }, null))
            if (step.say) controller.enqueue(chunk({ content: step.say }, null))
            if (step.tool) controller.enqueue(chunk({ tool_calls: [{ index: 0, id: `call_${requests.length}`, type: 'function', function: { name: step.tool, arguments: '{}' } }] }, null))
          }
          controller.enqueue(chunk({}, steps.some(step => step.tool) ? 'tool_calls' : 'stop'))
          controller.enqueue(encoder.encode('data: [DONE]\n\n'))
          controller.close()
          seen.done = true
        } catch { seen.cut = true }
      },
      cancel() { seen.cut = true },
    }), { headers: { 'content-type': 'text/event-stream' } })
  },
})
const realFetch = globalThis.fetch
globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : String(input))
  return url.hostname === '127.0.0.1' ? realFetch(input, init) : Promise.reject(new Error('测试不联网'))
}) as typeof fetch

const directory = await mkdtemp(path.join(tmpdir(), 'pr-steer-test-'))
for (const key of Object.keys(process.env)) if (/^(ANTHROPIC|OPENAI|PR_|RUNPACEFLOW|TAVILY|HEALTH_|BAIDU|ADMIN|SETTINGS)/.test(key)) delete process.env[key]
Object.assign(process.env, {
  DATABASE_URL: `file:${directory}/test.db`, PR_PERSONA_LLM: 'off', SETTINGS_ENCRYPTION_KEY: 'local-test-encryption-key-0123456789',
  OPENAI_API_KEY: 'fake-key', OPENAI_BASE_URL: `http://127.0.0.1:${modelServer.port}/v1`, OPENAI_MODEL: 'fake-model',
})
delete process.env.DATABASE_AUTH_TOKEN

const { chatWithPr } = await import('../server/lib/pr/chat')
const { createChatInvite, redeemChatInvite } = await import('../server/lib/pr/chat-access')
const { listConversationMessages } = await import('../server/lib/pr/conversation-store')
const { callPrModel } = await import('../server/lib/pr/model')
const { SteerInbox } = await import('../server/lib/pr/steering')
const { default: steerRoutes } = await import('../server/routes/chat-steer')

let checks = 0
async function check(name: string, fn: () => Promise<void>) {
  requests = []
  script = []
  await fn()
  checks++
  console.log(`PASS ${name}`)
}
async function until(what: string, test: () => boolean) {
  for (let waited = 0; waited < 5000; waited += 5) {
    if (test()) return
    await sleep(5)
  }
  throw new Error(`等不到:${what}`)
}
const invite = await createChatInvite('test')
const redeemed = await redeemChatInvite(invite.token)
assert(redeemed.ok)
const headers = { Authorization: `Bearer ${redeemed.grant.token}`, 'Content-Type': 'application/json' }
const steer = (body: object, auth: Record<string, string> = headers) => steerRoutes.request('/', { method: 'POST', headers: auth, body: JSON.stringify(body) })
const count = (text: string, part: string) => text.split(part).length - 1
const history = async (threadId: string) => (await listConversationMessages(threadId)).reverse().map(message => `${message.role}:${message.content}`)
/** 发一句,边收流边记下页面会显示成什么样 */
function ask(message: string, turnId: string, threadId: string | null = null) {
  const shown = { text: '', thinking: '' }
  const reply = chatWithPr({
    message, turnId, threadId,
    onStream: event => {
      if (event.type === 'text') shown.text += event.delta
      else if (event.type === 'thinking') shown.thinking += event.delta
      else if (event.type === 'text_reset') shown.text = ''
    },
  })
  return { shown, reply }
}

try {
  let threadId = ''
  await check('正在写的时候插话:停笔,带上两句重新答,只留新的回复', async () => {
    script = [
      [{ think: '先想想' }, { say: '明天跑 10 公里' }, { wait: 1500, say: '，这半句不该出现' }],
      [{ say: '那就跑 5 公里，别带计时。' }],
    ]
    const { shown, reply } = ask('明天跑多少', 'turn-1')
    await until('写出第一段', () => shown.text.length > 0)
    const started = Date.now()
    assert.equal((await steer({ turnId: 'turn-1', message: '膝盖有点酸' })).status, 200)
    const result = await reply
    assert(Date.now() - started < 1200, '不等上一段写完')
    assert.equal(result.answer, '那就跑 5 公里，别带计时。')
    assert.equal(shown.text, result.answer, '半截话已经清掉')
    assert.equal(requests.length, 2)
    assert(requests[0].cut && !requests[0].done, '第一次请求被掐断')
    assert(requests[1].messages.includes('明天跑多少') && requests[1].messages.includes('膝盖有点酸'))
    assert(!requests[1].messages.includes('明天跑 10 公里'), '作废的半截不再给模型看')
    threadId = result.threadId
    assert.deepEqual(await history(threadId), ['user:明天跑多少', 'user:膝盖有点酸', 'assistant:那就跑 5 公里，别带计时。'])
  })
  await check('还在想、一个字没写时插话:一样立刻重来', async () => {
    script = [[{ think: '琢磨中' }, { wait: 1500, say: '不该出现' }], [{ think: '再想' }, { say: '两句都看到了' }]]
    const { shown, reply } = ask('第一句', 'turn-2')
    await until('开始想', () => shown.thinking.length > 0)
    await steer({ turnId: 'turn-2', message: '第二句' })
    assert.equal((await reply).answer, '两句都看到了')
    assert.equal(shown.thinking, '琢磨中\n\n再想', '两段思考分开')
  })
  await check('连着插两句:都看到', async () => {
    script = [[{ say: '甲' }, { wait: 800, say: '不该出现' }], [{ wait: 800, say: '也可能被掐断' }], [{ say: '收到两句' }]]
    const { shown, reply } = ask('开头', 'turn-3')
    await until('写出第一段', () => shown.text.length > 0)
    await Promise.all([steer({ turnId: 'turn-3', message: '补充一' }), steer({ turnId: 'turn-3', message: '补充二' })])
    await reply
    const last = requests.at(-1)!
    assert.deepEqual([count(last.messages, '补充一'), count(last.messages, '补充二')], [1, 1])
    assert(last.done)
  })
  await check('下一条正常发:插过的话在历史里只有一份', async () => {
    script = [[{ say: '记得，膝盖酸就减量。' }]]
    await ask('还记得我说的吗', 'turn-4', threadId).reply
    assert.equal(count(requests[0].messages, '膝盖有点酸'), 1)
    assert.equal(count(requests[0].messages, '（他在你回答到一半'), 0)
  })
  await check('刚发出、还没开始答就补一句:并进开头那条,不用重来', async () => {
    script = [[{ say: '一起答' }]]
    const { reply } = ask('头一句', 'turn-5')
    let status = 409
    // 轮次登记要等会话建好,几毫秒
    while (status === 409 && !requests.length) status = (await steer({ turnId: 'turn-5', message: '马上补的' })).status
    assert.equal(status, 200)
    const result = await reply
    const last = requests.at(-1)!
    assert.equal(count(last.messages, '马上补的'), 1)
    assert.deepEqual(await history(result.threadId), ['user:头一句', 'user:马上补的', 'assistant:一起答'])
  })
  await check('打回重写时,模型仍看得到插的那句', async () => {
    script = [[{ say: '诊断' }, { wait: 800, say: 'x' }], [{ say: '诊断是跟腱炎，开个处方' }], [{ say: '像是跟腱累着了，不缓解就去看看。' }]]
    const { shown, reply } = ask('脚后跟疼', 'turn-6')
    await until('写出第一段', () => shown.text.length > 0)
    await steer({ turnId: 'turn-6', message: '昨天爬山了' })
    assert.equal((await reply).answer, '像是跟腱累着了，不缓解就去看看。')
    assert.equal(requests.length, 3)
    assert.equal(count(requests[2].messages, '昨天爬山了'), 1)
  })
  await check('已经答完、编号不对:回 409,不留下没人答的消息', async () => {
    script = [[{ say: '答完了' }]]
    const result = await ask('一句', 'turn-7').reply
    assert.equal((await steer({ turnId: 'turn-7', message: '来晚了' })).status, 409)
    assert.equal((await steer({ turnId: '没有这轮', message: '来晚了' })).status, 409)
    assert.deepEqual(await history(result.threadId), ['user:一句', 'assistant:答完了'])
  })
  await check('模型没接上:照样回话,但标明是兜底(页面据此不再接着发排队的)', async () => {
    // 端口上没有服务 = 中转挂了
    const relay = process.env.OPENAI_BASE_URL
    process.env.OPENAI_BASE_URL = 'http://127.0.0.1:1/v1'
    const failed = await ask('在吗', 'turn-8').reply.finally(() => { process.env.OPENAI_BASE_URL = relay })
    assert.equal(failed.provider, 'local-rule')
    script = [[{ say: '在' }]]
    assert.notEqual((await ask('在吗', 'turn-9').reply).provider, 'local-rule')
  })
  await check('没有令牌、缺内容:拦住', async () => {
    assert.equal((await steer({ turnId: 'turn-7', message: 'x' }, {})).status, 401)
    assert.equal((await steer({ turnId: 'turn-7', message: '  ' })).status, 400)
    assert.equal((await steer({ message: 'x' })).status, 400)
  })
  await check('正在查数据时插话:不打断,查完一起给模型', async () => {
    script = [[{ tool: 'slow_lookup' }], [{ say: '查到 3 条，也按你说的减量。' }]]
    const inbox = new SteerInbox()
    let querying = false
    const reply = callPrModel('测试专用', [{ role: 'user', content: '查一下' }], {
      steer: inbox,
      tools: [{ name: 'slow_lookup', description: '慢查询', inputSchema: { type: 'object', properties: {} } }],
      executeTool: async () => { querying = true; await sleep(300); return '共 3 条' },
    })
    await until('开始查', () => querying)
    assert(inbox.push({ id: 'm1', text: '顺便减点量' }))
    assert.equal((await reply).content, '查到 3 条，也按你说的减量。')
    assert.equal(requests.length, 2, '没有多跑一次')
    assert(!requests.some(request => request.cut))
    assert(requests[1].messages.includes('共 3 条'))
    assert.equal(count(requests[1].messages, '顺便减点量'), 1)
    assert.equal(inbox.push({ id: 'm2', text: '太晚' }), false)
  })

  console.log(`\n${checks} 项通过`)
} finally {
  modelServer.stop(true)
  await rm(directory, { recursive: true, force: true })
}
// Reason: 后台任务(记忆蒸馏等)可能还挂着句柄,测试结束后直接退出。
process.exit(0)
