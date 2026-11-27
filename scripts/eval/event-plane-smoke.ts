/**
 * Event Plane 集成 smoke（不联网、不污染正式库）。
 *
 * 覆盖一期交付的每条硬约束：
 * 1. pi 唯一 loop 能跑工具往返并产出正文（faux provider 注入两段响应）；
 * 2. model-visible means logged：进模型前 emitModelVisible + assertInjection；
 * 3. seq 单调、append-only 事件流含 model.visible / tool.called / tool.completed / model.completed；
 * 4. clientProject 不泄漏 model.visible 原文（客户端视图拿不到健康数据/图片/系统提示）；
 * 5. deriveMessages 由事件流纯函数派生、surface=shadowed 只标记不删除；
 * 6. getEventsAfter 可作 SSE 补差出口；
 * 7. waterfall 钩子链按 order 执行、超时隔离、每轮重算。
 *
 * 运行：bun run scripts/eval/event-plane-smoke.ts
 */
import { rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { PiCall, PiGateway } from '../../server/lib/pr/pi-runner'
import type { WaterfallHook } from '../../server/lib/events/hooks'

const dbPath = join(tmpdir(), `pr-event-plane-smoke-${process.pid}.db`)
process.env.DATABASE_URL = `file:${dbPath}`
process.env.OPENAI_API_KEY = 'smoke-key' // 只为让 resolveGateway 不报错；本 smoke 不走网关

const { createFauxRuntime, fauxAssistantMessage, fauxToolCall } = await import('./pi-faux')
const { runPiLoop } = await import('../../server/lib/pr/pi-runner')
const {
  assertInjection,
  clientProject,
  deriveMessages,
  emit,
  emitModelVisible,
  eventSignature,
  getEventsAfter,
  listEvents,
  sha256,
} = await import('../../server/lib/events')
const { runWaterfall } = await import('../../server/lib/events/hooks')

function assert(condition: unknown, message: string) {
  if (!condition) throw new Error(`SMOKE FAILED: ${message}`)
  console.log(`  ✓ ${message}`)
}

const { runtime, model } = await createFauxRuntime([
  fauxAssistantMessage(fauxToolCall('query_activities', { days: 7 })),
  fauxAssistantMessage('近 7 天跑了 3 次，共 28 公里。'),
])
const gateway: PiGateway = {
  api: 'openai-completions',
  provider: 'openai-compatible',
  modelId: model.id,
  baseUrl: 'http://127.0.0.1:1/v1',
  apiKey: 'smoke-key',
}

const sessionId = `smoke-thread-${process.pid}`
const runId = `smoke-run-${process.pid}`
const streamEvents: string[] = []

const call: PiCall = {
  system: '你是跑步教练，回答简短。',
  turns: [{ role: 'user', content: '最近跑得怎么样？' }],
  maxTokens: 500,
  images: [],
  tools: [
    {
      name: 'query_activities',
      description: '查询最近 N 天的活动',
      inputSchema: { type: 'object', properties: { days: { type: 'integer' } }, required: ['days'] },
    },
  ],
  executeTool: async (name, input) => {
    assert(name === 'query_activities', '工具名正确路由')
    assert((input as { days: number }).days === 7, 'JSON Schema → TypeBox 参数校验后仍完整')
    return '近 7 天: 3 次 / 28 km'
  },
  maxToolRounds: 3,
  onToolCall: (name, _input, result) => streamEvents.push(`tool_result:${name}:${result.slice(0, 12)}`),
  onStream: evt => streamEvents.push(`${evt.type}:${evt.delta ?? evt.name ?? ''}`),
  eventContext: { sessionId, runId, tenantId: 'default', principalId: 'owner' },
}

console.log('=== 1. pi 唯一 loop + 工具往返 ===')
const result = await runPiLoop(call, gateway, model, runtime)
assert(result.content.includes('28 公里'), `模型产出正文：${result.content}`)
assert(result.provider === 'openai-compatible', 'provider 标签保留')
assert(streamEvents.some(e => e.startsWith('text:')), 'onStream 桥出 text_delta')
assert(streamEvents.some(e => e.startsWith('tool_result:')), 'onToolCall 桥出工具结果')

console.log('=== 2. append-only 事件流与单调 seq ===')
const events = await listEvents(sessionId)
const types = events.map(e => e.type)
assert(types.includes('model.visible'), 'model.visible 已登记（真文本，不是计数）')
assert(types.includes('tool.called'), 'tool.called 已登记')
assert(types.includes('tool.completed'), 'tool.completed 已登记（结果不再 fire-and-forget 截断）')
assert(types.includes('model.completed'), 'model.completed 已登记')
assert(events.every((e, i) => i === 0 || e.seq > events[i - 1].seq), '会话内 seq 严格单调递增')
const visible = events.find(e => e.type === 'model.visible')!
assert(typeof visible.payload.text === 'string' && (visible.payload.text as string).includes('你是跑步教练'), 'payload 里是真正给模型看的完整文本')
assert(visible.visibility === 'admin', 'model.visible 原文只给 admin 视图')

console.log('=== 3. 注入审计闸 ===')
const receipt = await emitModelVisible({ sessionId, runId, text: '登记过的上下文', blockKeys: ['memory'] })
assertInjection(receipt, '登记过的上下文')
let rejected = false
try {
  assertInjection(receipt, '绕过事件流的注入内容')
} catch {
  rejected = true
}
assert(rejected, '未登记内容被拒绝注入（model-visible means logged）')

console.log('=== 4. clientProject 白名单不泄漏 ===')
assert(clientProject(visible, 'client') === null, '客户端视图拿不到 model.visible 原文')
const publicEvent = events.find(e => e.type === 'model.completed')!
const projected = clientProject(publicEvent, 'client')
assert(projected !== null && !('text' in (projected.payload as object)), '客户端投影只给白名单字段，不含正文')
assert(clientProject(visible, 'admin') !== null, 'admin 视图可回放原文')
const sensitive = await emit({
  sessionId, runId, type: 'config.changed', visibility: 'admin',
  payload: { key: 'ANTHROPIC_API_KEY', value: 'sk-secret-1234', source: 'override' },
})
assert(clientProject(sensitive, 'client') === null, 'admin 载荷绝不出现在客户端视图')

console.log('=== 5. deriveMessages 纯函数派生 + 三态 surface ===')
const derived = deriveMessages(events, { view: 'model' })
assert(derived.some(m => m.role === 'user' && m.content.includes('最近跑得怎么样')), 'user 上下文由 model.visible 派生')
assert(derived.some(m => m.role === 'assistant' && m.content.includes('28 公里')), 'assistant 回复由 model.completed 派生')
assert(sha256(deriveMessages(events, { view: 'model' }).map(m => m.content).join('|')) === sha256(derived.map(m => m.content).join('|')), '同一串事件派生结果确定（可作 diff 基线）')
await emit({ sessionId, runId, type: 'model.visible', surface: 'shadowed', visibility: 'admin', payload: { text: '被压缩遮蔽的旧上下文' } })
const afterShadow = await listEvents(sessionId)
assert(!deriveMessages(afterShadow, { view: 'model' }).some(m => m.content.includes('被压缩遮蔽')), 'shadowed 不进模型上下文')
assert(deriveMessages(afterShadow, { view: 'admin' }).some(m => m.content.includes('被压缩遮蔽')), 'shadowed 行仍可回放（只标记不删除）')
assert(eventSignature(afterShadow).startsWith('1:model.visible:current'), 'eventSignature 可作换核前后 diff 契约')

console.log('=== 6. SSE 补差出口 ===')
const after = await getEventsAfter(sessionId, visible.seq)
assert(after.length > 0 && after.every(e => e.seq > visible.seq), 'getEventsAfter 返回 afterSeq 之后的事件')

console.log('=== 7. waterfall 钩子链 ===')
type Assembly = { tags: string[]; value: number }
const hooks: WaterfallHook<Assembly>[] = [
  { name: 'second', order: 20, async apply(a, _ctx, next) { const b = await next(); return { ...b, tags: [...b.tags, 'second'] } } },
  { name: 'first', order: 10, async apply(a, _ctx, next) { const b = await next(); return { ...b, tags: [...b.tags, 'first'], value: b.value + 1 } } },
  { name: 'hang', order: 15, timeoutMs: 30, async apply() { await new Promise(r => setTimeout(r, 500)); throw new Error('should not reach') } },
  { name: 'thrower', order: 25, onError: 'throw', async apply() { throw new Error('硬校验必须拦住') } },
]
const chain = await runWaterfall(hooks.filter(h => h.name !== 'thrower'), { tags: [], value: 0 }, { sessionId, runId, turn: 0 })
assert(chain.assembly.value === 1, 'order 10 钩子改写生效')
assert(chain.assembly.tags.join(',') === 'second,first', 'waterfall 后置改写顺序正确（下游先跑）')
assert(chain.failed.includes('hang'), '硬超时钩子被隔离，未拖垮整轮')
let hardGuardTriggered = false
try {
  await runWaterfall(hooks.filter(h => h.name !== 'hang'), { tags: [], value: 0 }, { sessionId, runId, turn: 1 })
} catch {
  hardGuardTriggered = true
}
assert(hardGuardTriggered, 'onError:throw 的硬校验钩子能拦住整轮（不被上游 isolate 吞掉）')

console.log('=== 8. 事件序列契约（换核前后的 diff 基线）===')
const { assertEventSequence, diffEventSequences, CHAT_RUN_SEQUENCE } = await import('./event-sequence')
const contractSession = `contract-${process.pid}`
const sequence = [
  'context.assembled', 'model.visible', 'tool.called', 'tool.completed', 'model.completed',
  'evaluation.completed', 'model.completed', 'evaluation.completed', 'output.persisted',
] as const
for (const type of sequence) await emit({ sessionId: contractSession, runId, type, payload: {} })
const contractEvents = await listEvents(contractSession)
const verdict = assertEventSequence(contractEvents, CHAT_RUN_SEQUENCE)
assert(verdict.ok, `主链路事件序列符合契约${verdict.problems.length ? `（${verdict.problems.join('; ')}）` : ''}`)
assert(diffEventSequences(contractEvents, contractEvents).ok, '同一串事件 diff 为空')
const missingOne = contractEvents.filter(e => e.type !== 'tool.called')
const changed = diffEventSequences(contractEvents, missingOne)
assert(!changed.ok && changed.at !== undefined, `删掉一条工具事件被 diff 精确定位到第 ${changed.at} 步`)

console.log('=== 9. 定时任务事件幂等（替代 PR_SCHEDULER=off 的第一层）===')
const { claimJobRun, completeJobRun } = await import('../../server/lib/events/jobs')
const period = '2026-11-25'
const claimA = await claimJobRun('daily_review', period, `job-run-a-${process.pid}`, 'instance-a')
const claimB = await claimJobRun('daily_review', period, `job-run-b-${process.pid}`, 'instance-b')
assert(claimA.claimed && !claimB.claimed, '同一 (job, period) 只有第一个实例抢到，第二个跳过')
const claimC = await claimJobRun('daily_review', '2026-11-26', `job-run-c-${process.pid}`, 'instance-a')
assert(claimC.claimed, '换一个周期可以再次执行')
await completeJobRun({
  jobId: 'daily_review', periodKey: period, runId: `job-run-a-${process.pid}`,
  parentSeq: claimA.seq, ok: true, durationMs: 1234,
})
const jobEvents = await listEvents('job:daily_review')
assert(jobEvents.filter(e => e.type === 'job.scheduled').length === 2, '两条 scheduled（两个周期各一条）')
assert(jobEvents.filter(e => e.type === 'job.completed').length === 1, '一条 completed，parentSeq 形成因果链')
assert(jobEvents.find(e => e.type === 'job.completed')?.parentSeq === claimA.seq, 'completed.parentSeq 指向占位事件')

console.log('=== 10. pi 1.6 原生 provider 事件（内联扩展桥，admin-only）===')
const { PR_EVENT_TYPES } = await import('../../server/lib/events/types')
const finalEvents = await listEvents(sessionId)
const native = finalEvents.filter(e => e.type === 'provider.request' || e.type === 'provider.response' || e.type === 'run.settled')
assert(native.some(e => e.type === 'provider.response'), 'after_provider_response 桥出 provider.response')
assert(native.some(e => e.type === 'run.settled'), 'agent_settled 桥出 run.settled（带 aborted）')
assert(native.length > 0 && native.every(e => e.surface === 'log_only' && e.visibility === 'admin'), '原生事件 log_only + admin：不进模型上下文、不进客户端')
assert(native.every(e => clientProject(e, 'client') === null), 'clientProject 拒绝全部原生事件')
assert(native.every(e => clientProject(e, 'admin') !== null), 'admin 视图可回放原生事件')
assert(native.every(e => e.parentSeq === visible.seq), '原生事件 parentSeq 指向 model.visible，形成因果链')
const providerResponse = finalEvents.find(e => e.type === 'provider.response')!
assert(typeof providerResponse.payload.status === 'number', 'provider.response 带 HTTP status')
assert(finalEvents.find(e => e.type === 'run.settled')?.payload.aborted === false, 'run.settled 区分正常结束与 aborted')
assert(!deriveMessages(finalEvents, { view: 'model' }).some(m => m.content.includes('pi.after_provider_response')), '原生事件不污染 deriveMessages')
// before_provider_request 只有真实 HTTP 网关组装 payload 时才触发；faux 直接返回 stream。
// 契约里仍注册该类型，生产网关会桥出「实际发给模型的请求指纹」。
assert(PR_EVENT_TYPES.includes('provider.request'), 'provider.request 已在事件契约注册（真实网关桥出实际请求指纹）')

console.log('=== EVENT PLANE SMOKE OK ===')
rmSync(dbPath, { force: true })
rmSync(`${dbPath}-wal`, { force: true })
rmSync(`${dbPath}-shm`, { force: true })
