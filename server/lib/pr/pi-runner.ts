/**
 * 唯一核心 loop（一期）：pi SDK 的 createAgentSession 接管模型工具循环。
 *
 * 取代 model.ts 里 Anthropic / OpenAI 各一份手写 for —— 编排状态不再散在闭包里，
 * 生命周期事件由 session.subscribe 统一桥出，业务规则留在宿主侧钩子链。
 *
 * 硬约束（安全边界，与 pi 版本无关）：
 * - noTools:'builtin' 关掉 pi 内建 read/bash/edit/write（pr-agent 只需 5 个只读查询工具）；
 * - cwd / agentDir 指中性空临时目录，skillsOverride 恒空、noExtensions 全开
 *   （否则 `.pi/skills` / 磁盘扩展自动执行是 RCE 面）。
 *   `extensionFactories` 是内联工厂，不受 noExtensions 影响，用来接 pi 原生生命周期事件；
 * - headless 不传 uiContext；停用用工具结果的 terminate:true，不调 abort()；
 * - 版本锁 1.6.1（pi 最新 stable，不对齐其它项目的版本）；适配代码只在这一处，升级只改这里。
 *
 * 事件层集成：进模型前 emitModelVisible + assertInjection（model-visible means logged），
 * 工具调用 / 回复落 append-only 事件流，且 tenant/principal 由 eventContext 按轮注入。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { type Model } from '@earendil-works/pi-ai'
import { Type, type TSchema } from 'typebox'
import {
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  createAgentSession,
  type AgentSession,
  type ExtensionAPI,
  type ToolDefinition,
} from '@earendil-works/pi-coding-agent'

import {
  assertInjection,
  emit,
  emitModelVisible,
  sha256,
  DEFAULT_PRINCIPAL_ID,
  DEFAULT_TENANT_ID,
  type Seq,
} from '@/lib/events'
import { generateId } from '@/lib/utils'

import { runWithSteer, withSteer, type SteerInbox } from './steering'

// ── 对 model.ts 的输入契约（避免与 model.ts 产生运行时循环依赖，只传数据） ──

export interface PiTurn {
  role: 'user' | 'assistant'
  content: string
}

export interface PiImage {
  base64: string
  mediaType: string
}

export interface PiToolSpec {
  name: string
  description: string
  inputSchema: Record<string, unknown>
}

export interface PiStreamEvent {
  type: 'thinking' | 'text' | 'tool' | 'text_reset'
  delta?: string
  name?: string
}

/** 事件上下文：宿主按轮注入，pi 自己不持有租户概念。 */
export interface PiEventContext {
  sessionId: string
  runId: string
  tenantId?: string
  principalId?: string
  parentSeq?: Seq | null
}

export interface PiGateway {
  api: 'anthropic-messages' | 'openai-completions' | 'openai-responses'
  provider: 'claude' | 'openai-compatible'
  modelId: string
  baseUrl: string
  apiKey: string
  headers?: Record<string, string>
}

export interface PiCall {
  system: string
  turns: PiTurn[]
  maxTokens: number
  images: PiImage[]
  tools: PiToolSpec[]
  executeTool?: (name: string, input: unknown) => Promise<string>
  maxToolRounds: number
  onToolCall?: (name: string, input: unknown, result: string) => void
  onStream?: (evt: PiStreamEvent) => void
  /** 空响应时抛错而不是返回道歉文案。落库类调用必须开,否则道歉会被当成正文存下来。 */
  failOnEmpty?: boolean
  eventContext?: PiEventContext
  steer?: SteerInbox
}

export interface PiResult {
  content: string
  model: string
  provider: 'claude' | 'openai-compatible'
}

/** 原 model.ts 工具轮耗尽/空响应时的可读兜底，避免前端显示「网络出错」。 */
const EMPTY_REPLY_FALLBACK = '抱歉，我这次没能得出结论，请再问我一次或换个说法。'
const TOOL_EXHAUSTED_HINT = '已获取足够信息，请立即基于以上结果用最终结论直接回答用户，不要再调用任何工具。'

// ── JSON Schema → TypeBox（pi 的 ToolDefinition.parameters 要 TSchema） ──

function toTypeBox(schema: Record<string, unknown> | undefined): TSchema {
  if (!schema || typeof schema !== 'object') return Type.Any()
  switch (schema.type) {
    case 'object': {
      const properties: Record<string, TSchema> = {}
      const required = new Set(
        Array.isArray(schema.required) ? (schema.required as string[]).filter(k => typeof k === 'string') : [],
      )
      const props = (schema.properties ?? {}) as Record<string, Record<string, unknown>>
      for (const [key, value] of Object.entries(props)) {
        const child = toTypeBox(value)
        properties[key] = required.has(key) ? child : Type.Optional(child)
      }
      return Type.Object(properties)
    }
    case 'string': {
      const values = Array.isArray(schema.enum) ? schema.enum.filter(v => typeof v === 'string') : []
      if (values.length > 1) return Type.Union(values.map(v => Type.Literal(v)))
      if (values.length === 1) return Type.Literal(values[0])
      return Type.String()
    }
    case 'integer':
      return Type.Integer()
    case 'number':
      return Type.Number()
    case 'boolean':
      return Type.Boolean()
    case 'array':
      return Type.Array(toTypeBox((schema.items ?? {}) as Record<string, unknown>))
    default:
      return Type.Any()
  }
}

// ── 网关解析：runtime_settings 每次调用重读，改模型/网关免重启立即生效 ──

const DEFAULT_CLAUDE_MODEL = 'claude-sonnet-4-20250514'
const DEFAULT_OPENAI_MODEL = 'gpt-4o'
const ANTHROPIC_BETA = 'context-1m-2025-08-07'

/**
 * 把 pr-agent 的两套 env 配置映射成一个 pi Model 对象。
 * Model 自带 baseUrl / headers —— 第三方网关要的 `anthropic-beta: context-1m`
 * 与自定义 baseURL 都在这里落地，不需要改 pi 的代码。
 */
export function resolveGateway(
  settings: Record<string, string>,
  images: PiImage[],
  maxTokens: number,
  /** 指定优先 provider（review.ts 的 PR_REVIEW_PROVIDER 降级链用）；缺省按 anthropic → openai。 */
  prefer?: 'claude' | 'openai-compatible',
): { gateway: PiGateway; model: Model<string> } {
  const anthropic = () => {
    const textModel = settings.PR_REVIEW_MODEL || settings.ANTHROPIC_MODEL || DEFAULT_CLAUDE_MODEL
    const modelId = images.length && settings.ANTHROPIC_VISION_MODEL ? settings.ANTHROPIC_VISION_MODEL : textModel
    const gateway: PiGateway = {
      api: 'anthropic-messages',
      provider: 'claude',
      modelId,
      baseUrl: settings.ANTHROPIC_BASE_URL || 'https://api.anthropic.com',
      apiKey: settings.ANTHROPIC_API_KEY,
      headers: { 'anthropic-beta': ANTHROPIC_BETA },
    }
    return { gateway, model: buildModel(gateway, maxTokens, images.length > 0) }
  }
  const openai = () => {
    const gateway: PiGateway = {
      api: settings.OPENAI_API_FORMAT === 'responses' ? 'openai-responses' : 'openai-completions',
      provider: 'openai-compatible',
      modelId: settings.PR_REVIEW_MODEL || settings.OPENAI_MODEL || DEFAULT_OPENAI_MODEL,
      baseUrl: settings.OPENAI_BASE_URL || 'https://api.openai.com/v1',
      apiKey: settings.OPENAI_API_KEY,
    }
    return { gateway, model: buildModel(gateway, maxTokens, images.length > 0) }
  }

  if (prefer === 'claude') {
    if (!settings.ANTHROPIC_API_KEY) throw new Error('ANTHROPIC_API_KEY not configured')
    return anthropic()
  }
  if (prefer === 'openai-compatible') {
    if (!settings.OPENAI_API_KEY) throw new Error('OPENAI_API_KEY not configured')
    return openai()
  }
  if (settings.ANTHROPIC_API_KEY) return anthropic()
  if (settings.OPENAI_API_KEY) return openai()
  throw new Error('未配置任何 AI 服务（ANTHROPIC_API_KEY / OPENAI_API_KEY）')
}

/**
 * Chat Completions 网关用自己的 provider id。
 * Reason: pi 内置的 `openai` provider 固定走 Responses API,会无视 model.api ——
 * 配成 chat 的第三方网关实际收到的是 /responses,只支持 Chat 的网关会全部失败。
 */
const CHAT_GATEWAY_PROVIDER = 'openai-chat-gateway'

function piProviderId(gateway: PiGateway): string {
  if (gateway.provider === 'claude') return 'anthropic'
  return gateway.api === 'openai-completions' ? CHAT_GATEWAY_PROVIDER : 'openai'
}

function buildModel(gateway: PiGateway, maxTokens: number, seesImages: boolean): Model<string> {
  // 第三方网关普遍只认 max_tokens,也不认 OpenAI 私有的 store / developer 角色;官方地址交给 pi 自己判断。
  const thirdPartyChat = gateway.api === 'openai-completions' && !/(^|\.)openai\.com$/.test(new URL(gateway.baseUrl).hostname)
  return {
    id: gateway.modelId,
    name: gateway.modelId,
    api: gateway.api,
    provider: piProviderId(gateway),
    baseUrl: gateway.baseUrl,
    reasoning: false,
    input: seesImages ? ['text', 'image'] : ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 200_000,
    maxTokens,
    ...(gateway.headers ? { headers: gateway.headers } : {}),
    ...(thirdPartyChat
      ? { compat: { maxTokensField: 'max_tokens', supportsStore: false, supportsDeveloperRole: false } }
      : {}),
  } as Model<string>
}

// ── 消息形状 ──

interface TextBlock {
  type: 'text'
  text: string
}

function textOf(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((block): block is TextBlock => Boolean(block) && (block as TextBlock).type === 'text')
    .map(block => block.text)
    .join('')
}

/**
 * 取模型自己说的话;用户消息、工具结果一律返回空。
 * Reason: pi 的事件和 session.messages 里也混着刚发出去的 user 消息和工具结果。不按角色过滤,
 * 模型空响应时「最后一段非空文本」就是提示词原文 —— 会被当成回答落库、显示给用户。
 */
function assistantTextOf(message: unknown): string {
  const typed = message as { role?: string; content?: unknown } | undefined
  return typed?.role === 'assistant' ? textOf(typed.content).trim() : ''
}

/** 把宿主交给 pi 的全部内容序列化成「模型可见」文本，供注入审计闸校验。 */
function serializeVisible(system: string, turns: PiTurn[]): string {
  return [
    `[system]\n${system}`,
    ...turns.map(turn => `[${turn.role}]\n${turn.content}`),
  ].join('\n\n')
}

// ── 主 loop ──

interface SessionBundle {
  session: AgentSession
  sessionManager: SessionManager
  beforeCount: number
  dir: string
}

// ── pi 1.6 原生 provider 生命周期事件（内联扩展桥） ──

type NativeEventKind = 'provider.request' | 'provider.response' | 'run.settled'
type NativeEventHandler = (kind: NativeEventKind, payload: Record<string, unknown>) => void

/**
 * 只落不可逆指纹与结构摘要：真实请求 payload 可能含密钥 / 健康数据 / 图片，
 * 绝不写进事件流。admin 侧可拿它与「宿主组装文本」的指纹做差异比对，
 * 回答「我以为给模型的内容，和 pi 实际发出的请求是不是同一份」。
 */
function digestPayload(value: unknown): Record<string, unknown> {
  let serialized = ''
  try {
    serialized = JSON.stringify(value) ?? ''
  } catch {
    serialized = '[unserializable]'
  }
  const keys = value && typeof value === 'object' && !Array.isArray(value)
    ? Object.keys(value as Record<string, unknown>).slice(0, 20)
    : []
  return {
    sha256: sha256(serialized),
    byteLength: Buffer.byteLength(serialized, 'utf8'),
    keys,
  }
}

async function buildSession(
  call: PiCall,
  gateway: PiGateway,
  model: Model<string>,
  useTools: boolean,
  loopState: { toolRound: number },
  runtimeOverride: ModelRuntime | undefined,
  onNativeEvent: NativeEventHandler,
): Promise<SessionBundle> {
  const dir = mkdtempSync(join(tmpdir(), 'pr-pi-'))
  // pi 1.x：authStorage / modelRegistry 合并成异步 ModelRuntime。
  // 全部指向本次 run 的中性临时目录，禁止联网刷新模型目录、禁止读全局 ~/.pi。
  const modelRuntime = runtimeOverride ?? await ModelRuntime.create({
    authPath: join(dir, 'auth.json'),
    modelsPath: null,
    allowModelNetwork: false,
    refreshOnCreate: false,
  })
  // 注入的 runtime（评测用 faux provider）自带 credential，不要再覆盖。
  if (!runtimeOverride) {
    if (model.provider === CHAT_GATEWAY_PROVIDER) {
      modelRuntime.registerProvider(CHAT_GATEWAY_PROVIDER, {
        api: model.api,
        baseUrl: gateway.baseUrl,
        // 占位:pi 注册时要求非空。真正的密钥走下面的 setRuntimeApiKey,
        // 不放这里是因为 pi 会解析配置值里的 `$变量` / `!命令` 写法。
        apiKey: 'set-at-runtime',
        models: [model],
      } as never)
    }
    await modelRuntime.setRuntimeApiKey(model.provider, gateway.apiKey)
  }
  // 自动压缩/重试全关：pr-agent 的上下文由宿主装配轮次控制，降级链由宿主层包
  const settingsManager = SettingsManager.inMemory({
    compaction: { enabled: false, reserveTokens: 0, keepRecentTokens: 1 },
    retry: { enabled: false },
  } as never)
  const sessionManager = SessionManager.inMemory()

  // 历史按原生 turns 预填；最后一条 user 交给 session.prompt() 触发 loop
  const turns = call.turns.length ? call.turns : [{ role: 'user' as const, content: '' }]
  const promptTurn = turns[turns.length - 1]
  const history = turns.slice(0, -1)
  for (const turn of history) {
    if (turn.role === 'user') {
      sessionManager.appendMessage({ role: 'user', content: turn.content, timestamp: Date.now() } as never)
    } else {
      sessionManager.appendMessage({
        role: 'assistant',
        content: [{ type: 'text', text: turn.content }],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
        stopReason: 'stop',
        timestamp: Date.now(),
      } as never)
    }
  }

  const loader = new DefaultResourceLoader({
    cwd: dir,
    agentDir: dir,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    systemPrompt: call.system,
    skillsOverride: () => ({ skills: [], diagnostics: [] }),
    // pi 1.6：noExtensions 只禁「磁盘/配置里发现的扩展」，内联工厂独立装载。
    // 用它把 provider 生命周期事件桥进 Event Plane，安全边界不放松：
    // 仍然没有任何来自磁盘的扩展代码会被执行。
    extensionFactories: [(pi: ExtensionAPI) => {
      pi.on('before_provider_request', event => {
        onNativeEvent('provider.request', {
          ...digestPayload(event.payload),
          source: 'pi.before_provider_request',
        })
      })
      pi.on('after_provider_response', event => {
        const headers = (event.headers ?? {}) as Record<string, string | null>
        // headers 可能含 set-cookie / authorization，只挑可观测的请求标识
        const requestId = headers['x-request-id'] ?? headers['request-id'] ?? null
        onNativeEvent('provider.response', {
          status: event.status,
          requestId,
          source: 'pi.after_provider_response',
        })
      })
      pi.on('agent_settled', event => {
        onNativeEvent('run.settled', { aborted: event.aborted, source: 'pi.agent_settled' })
      })
    }],
  })
  await loader.reload()

  const customTools: ToolDefinition[] = useTools
    ? call.tools.map(tool => ({
        name: tool.name,
        label: tool.name,
        description: tool.description,
        parameters: toTypeBox(tool.inputSchema),
        executionMode: 'sequential' as const,
        async execute(_toolCallId: string, params: unknown) {
          // 轮次耗尽：不再执行工具，用正常文本逼模型收口（error 会被某些网关当工具失败而重试）。
          // 超出上限两轮仍不收口才 terminate 硬熔断，防 pi loop 被网关带着无限调工具。
          if (loopState.toolRound >= call.maxToolRounds) {
            return {
              content: [{ type: 'text', text: TOOL_EXHAUSTED_HINT }],
              details: { exhausted: true },
              terminate: loopState.toolRound >= call.maxToolRounds + 2,
            }
          }
          const result = await call.executeTool!(tool.name, params ?? {})
          return { content: [{ type: 'text', text: result }], details: {} }
        },
      })) as unknown as ToolDefinition[]
    : []

  const created = await createAgentSession({
    cwd: dir,
    agentDir: dir,
    model,
    modelRuntime,
    settingsManager,
    sessionManager,
    resourceLoader: loader,
    noTools: 'builtin',
    customTools,
    thinkingLevel: 'off',
  })
  const session = created.session
  await session.bindExtensions({
    abortHandler: () => void session.abort(),
    onError: e => console.warn('[pi-runner] extension error', e),
  })
  return { session, sessionManager, beforeCount: session.messages.length, dir }
}

/**
 * 跑一次 pi loop。失败时（含 400 疑似网关不支持 tools）由 callPrModel 层决定是否降级重试；
 * 这里只负责单次 run 的完整生命周期与事件桥。
 */
export async function runPiLoop(
  input: PiCall,
  gateway: PiGateway,
  model: Model<string>,
  /** 评测注入：自带 credential 的 ModelRuntime（faux provider）；生产不传。 */
  runtimeOverride?: ModelRuntime,
): Promise<PiResult> {
  // 开始之前就补的话并进他那条消息;之后补的由 runWithSteer 接
  const steered = input.steer?.messages.length ?? 0
  const call = { ...input, turns: withSteer(input.turns, input.steer?.messages ?? []) }
  const ctx = call.eventContext
  const tenantId = ctx?.tenantId ?? DEFAULT_TENANT_ID
  const principalId = ctx?.principalId ?? DEFAULT_PRINCIPAL_ID
  const sessionId = ctx?.sessionId ?? 'model-calls'
  const runId = ctx?.runId ?? generateId('model')

  // ── 注入前置审计闸：任何进 pi 的内容必须先成功登记为 model.visible ──
  const visibleText = serializeVisible(call.system, call.turns)
  const receipt = await emitModelVisible({
    sessionId,
    runId,
    text: visibleText,
    blockKeys: call.tools.map(tool => tool.name),
    parentSeq: ctx?.parentSeq ?? null,
  })
  assertInjection(receipt, visibleText)

  // pi 原生事件一律是审计流：log_only（不进模型上下文）+ admin（不进客户端投影），
  // parentSeq 指向 model.visible，形成「宿主登记 → 实际请求」的因果链。
  const onNativeEvent: NativeEventHandler = (kind, payload) => {
    void emit({
      tenantId,
      principalId,
      sessionId,
      runId,
      type: kind,
      surface: 'log_only',
      visibility: 'admin',
      parentSeq: receipt.seq,
      payload,
    }).catch(() => {})
  }

  const useTools = Boolean(call.tools.length && call.executeTool)
  // 共享计数：subscribe 的 tool_execution_start 递增，customTools.execute 读它做熔断。
  const loopState = { toolRound: 0 }
  /** toolCallId → 调用参数。 */
  const toolArgs = new Map<string, unknown>()
  const bundle = await buildSession(call, gateway, model, useTools, loopState, runtimeOverride, onNativeEvent)
  const { session, dir } = bundle

  // 会话级事件写入器：租户/主体每轮从 ctx 重算，不缓存跨轮状态
  const writeEvent = (type: Parameters<typeof emit>[0]['type'], payload: Record<string, unknown>, parentSeq?: Seq | null) =>
    emit({
      tenantId,
      principalId,
      sessionId,
      runId,
      type,
      parentSeq: parentSeq ?? ctx?.parentSeq ?? null,
      payload,
    })

  let streamedText = ''
  let textEmittedThisRound = false
  let interimText = ''
  let finalText = ''
  let modelError: string | undefined
  let thought = false

  const resetStreamedText = () => {
    if (textEmittedThisRound && call.onStream) {
      call.onStream({ type: 'text_reset' })
      textEmittedThisRound = false
      streamedText = ''
    }
  }

  const unsubscribe = session.subscribe(event => {
    if (event.type === 'turn_start') {
      // 新的一轮（工具轮/重试轮）：清掉上一轮流出的半截文本
      resetStreamedText()
      void writeEvent('tool.called', { name: '__turn__', turn: loopState.toolRound, internal: true }).catch(() => {})
      return
    }
    if (event.type === 'message_update') {
      const delta = event.assistantMessageEvent
      if (delta.type === 'text_delta') {
        streamedText += delta.delta
        textEmittedThisRound = true
        call.onStream?.({ type: 'text', delta: delta.delta })
      } else if (delta.type === 'thinking_delta') {
        thought = true
        call.onStream?.({ type: 'thinking', delta: delta.delta })
      }
      return
    }
    if (event.type === 'tool_execution_start') {
      loopState.toolRound++
      toolArgs.set(event.toolCallId, event.args)
      resetStreamedText()
      call.onStream?.({ type: 'tool', name: event.toolName })
      void writeEvent('tool.called', { name: event.toolName, turn: loopState.toolRound, input: event.args }, receipt.seq).catch(() => {})
      return
    }
    if (event.type === 'tool_execution_end') {
      const resultText = textOf((event.result as { content?: unknown } | undefined)?.content)
      // onToolCall 保留原语义（不截断 600 字，事件里也不再 fire-and-forget 丢结果）
      try {
        // 结束事件不带参数,用开始时记下的;写成空的话,下一轮就看不出上次查的是什么
        call.onToolCall?.(event.toolName, toolArgs.get(event.toolCallId) ?? {}, resultText)
      } catch {
        /* 观察钩子不影响主流程 */
      }
      void writeEvent(
        'tool.completed',
        { name: event.toolName, turn: loopState.toolRound, ok: !event.isError, result: resultText, byteLength: Buffer.byteLength(resultText, 'utf8') },
        receipt.seq,
      ).catch(() => {})
      return
    }
    if (event.type === 'message_end') {
      const text = assistantTextOf(event.message)
      if (text) interimText = text
      return
    }
    if (event.type === 'agent_end') {
      for (const message of event.messages) {
        const candidate = assistantTextOf(message)
        if (candidate) finalText = candidate
        const err = (message as { errorMessage?: string } | undefined)?.errorMessage
        if (err) modelError = err
      }
    }
  })

  try {
    const images = call.images.map(image => ({
      type: 'image' as const,
      data: image.base64,
      mimeType: image.mediaType,
    }))
    const promptText = call.turns.length ? call.turns[call.turns.length - 1].content : ''
    const start = () => session.prompt(promptText, images.length ? { images } : undefined)
    if (!call.steer) await start()
    else {
      await runWithSteer(session, call.steer, steered, start, {
        register: async text => assertInjection(await emitModelVisible({ sessionId, runId, text, parentSeq: receipt.seq }), text),
        onRestart: () => {
          ;[finalText, interimText, modelError] = ['', '', undefined]
          bundle.beforeCount = session.messages.length
          if (thought) call.onStream?.({ type: 'thinking', delta: '\n\n' })
        },
      })
    }

    // prompt 之后新增的消息里取最终正文（避免把预填历史算进去）
    for (const message of session.messages.slice(bundle.beforeCount)) {
      const candidate = assistantTextOf(message)
      if (candidate) finalText = candidate
    }

    if (modelError) throw new Error(`[pi-runner] 模型返回错误: ${modelError}`)

    const answer = finalText || interimText
    if (!answer && call.failOnEmpty) throw new Error('[pi-runner] 模型返回空内容')
    if (!answer) console.warn('[pi-runner] 空响应，返回兜底文案 (model=%s)', model.id)

    const content = answer || EMPTY_REPLY_FALLBACK
    await writeEvent(
      'model.completed',
      { text: content, model: model.id, provider: gateway.provider, length: content.length, usage: { toolRounds: loopState.toolRound } },
      receipt.seq,
    ).catch(() => {})
    return { content, model: model.id, provider: gateway.provider }
  } finally {
    unsubscribe()
    session.dispose()
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      /* 临时目录清理失败不影响主流程 */
    }
  }
}

