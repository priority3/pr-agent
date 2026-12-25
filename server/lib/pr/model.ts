/**
 * PR 文本生成统一网关（一期重构后）。
 *
 * 原来这里有两份手写 agent loop（Anthropic :287 / OpenAI :470），各自维护
 * 轮次、降级、空响应重试、流式重建 —— 「双 for 不能当基线」的那个问题。
 * 现在**唯一 loop 在 pi-runner.ts 的 pi SDK**，本文件只保留三件事：
 *   1. 对外契约（PrModelResult / PrModelCallOptions / PrStreamEvent）不变，全站调用方零改动；
 *   2. 读 runtime_settings → resolveGateway → 委托 runPiLoop；
 *   3. 宿主侧降级链（网关 400 疑似不支持 tools 时去掉工具重试一次）。
 *
 * 事件层（model-visible 审计闸 / tool.* / model.completed）在 runPiLoop 内统一落地，
 * 因此所有走 callPrModel 的旁路链路自动被覆盖，无需逐个接线。
 */
import { clip, isTracingEnabled, OI, withSpan } from '@/lib/observability/trace'
import { getRuntimeSettings } from '@/lib/config'

import {
  resolveGateway,
  runPiLoop,
  type PiCall,
  type PiEventContext,
  type PiImage,
  type PiStreamEvent,
  type PiTurn,
} from './pi-runner'
import type { SteerInbox } from './steering'

export interface PrModelResult {
  content: string
  model: string
  provider: 'claude' | 'openai-compatible'
}

/** 供多模态输入：base64 图片。 */
export interface PrModelImage {
  base64: string
  mediaType: 'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp'
}

/**
 * 从模型输出里稳健地取出 JSON 对象（容忍 ```json 围栏或前后杂字）。
 * 解析失败抛错，由调用方决定降级策略（记忆蒸馏跳过本次、会话摘要保持旧标题等）。
 */
export function parseModelJson(text: string): unknown {
  const cleaned = text.trim().replace(/^```(?:json)?/i, '').replace(/```$/i, '').trim()
  const start = cleaned.indexOf('{')
  const end = cleaned.lastIndexOf('}')
  const slice = start >= 0 && end > start ? cleaned.slice(start, end + 1) : cleaned
  return JSON.parse(slice)
}

/** 模型可调用的只读工具。 */
export interface PrModelToolSpec {
  name: string
  description: string
  inputSchema: Record<string, unknown>
}

/** 原生多轮消息（历史用真实 turns，不压成文本塞单条 user）。 */
export interface PrModelMessage {
  role: 'user' | 'assistant'
  content: string
}

/** 流式增量事件。 */
export type PrStreamEvent =
  | { type: 'thinking'; delta: string }
  | { type: 'text'; delta: string }
  | { type: 'tool'; name: string }
  | { type: 'text_reset' }

export interface PrModelCallOptions {
  maxTokens?: number
  /** 图片附着到最后一条 user 消息。 */
  images?: PrModelImage[]
  tools?: PrModelToolSpec[]
  /** 工具执行体；与 tools 同时提供才启用 tool use。 */
  executeTool?: (name: string, input: unknown) => Promise<string>
  /** 最多几轮工具往返，默认 3。 */
  maxToolRounds?: number
  /** 每次工具执行后的观察钩子（写快照用），抛错不影响主流程。 */
  onToolCall?: (name: string, input: unknown, result: string) => void
  /** 流式增量回调。 */
  onStream?: (evt: PrStreamEvent) => void
  /**
   * 指定优先 provider（review.ts 的 PR_REVIEW_PROVIDER 降级链用）。
   * 指定但对应密钥未配置时抛错，交给调用方换下一个 provider，不会静默落到另一个通道。
   */
  preferProvider?: 'claude' | 'openai-compatible'
  /** 空响应时抛错。对话保持默认(返回可读兜底文案);生成后要落库的调用应打开。 */
  failOnEmpty?: boolean
  /**
   * 事件上下文：宿主按轮注入 sessionId / runId / tenantId，
   * pi 自己不持有租户概念。缺省时事件流落到 'model-calls' 会话，
   * 保证旁路调用也有审计记录（二期再统一会话粒度）。
   */
  eventContext?: PiEventContext
  /** 他中途补的话从这里进来(见 steering.ts)。 */
  steer?: SteerInbox
}

function mapStream(evt: PiStreamEvent, sink: (e: PrStreamEvent) => void) {
  switch (evt.type) {
    case 'thinking':
      if (evt.delta) sink({ type: 'thinking', delta: evt.delta })
      break
    case 'text':
      if (evt.delta) sink({ type: 'text', delta: evt.delta })
      break
    case 'tool':
      if (evt.name) sink({ type: 'tool', name: evt.name })
      break
    case 'text_reset':
      sink({ type: 'text_reset' })
      break
  }
}

/** 第三方网关不透传 tools / cache_control 时会回 400；只在这类错误上降级。 */
function isBadRequest(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return /\b400\b|bad request|invalid_request_error/i.test(message)
}

export async function callPrModel(
  system: string,
  input: string | PrModelMessage[],
  opts: PrModelCallOptions = {},
): Promise<PrModelResult> {
  const settings = await getRuntimeSettings({ force: true })
  const maxTokens = opts.maxTokens ?? 2000
  const images: PiImage[] = (opts.images ?? []).map(image => ({
    base64: image.base64,
    mediaType: image.mediaType,
  }))
  const turns: PiTurn[] = typeof input === 'string'
    ? [{ role: 'user', content: input }]
    : input.map(turn => ({ role: turn.role, content: turn.content }))

  const { gateway, model } = resolveGateway(settings, images, maxTokens, opts.preferProvider)

  const call: PiCall = {
    system,
    turns,
    maxTokens,
    images,
    tools: (opts.tools ?? []).map(tool => ({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
    })),
    executeTool: opts.executeTool,
    maxToolRounds: opts.maxToolRounds ?? 3,
    onToolCall: opts.onToolCall,
    onStream: opts.onStream ? evt => mapStream(evt, opts.onStream!) : undefined,
    failOnEmpty: opts.failOnEmpty,
    eventContext: opts.eventContext,
    steer: opts.steer,
  }

  return withSpan(
    `llm.${gateway.provider}`,
    'LLM',
    {
      [OI.LLM_MODEL]: model.id,
      [OI.INPUT]: isTracingEnabled() ? clip(turns.map(t => t.content).join('\n'), 2000) : '',
      'llm.has_tools': call.tools.length > 0,
      'pr.has_image': images.length > 0,
    },
    async span => {
      let result: PrModelResult
      try {
        result = await runPiLoop(call, gateway, model)
      } catch (error) {
        // 宿主侧降级链：网关不支持 tools 时去掉工具重试一次（原 model.ts 的 400 降级语义）。
        // 缓存断点由 pi 自行处理，不再有「去 cache_control」这级。
        if (!isBadRequest(error) || !call.tools.length) throw error
        console.warn('[pr-model] 400，疑似 tools 不被支持，去工具重试:', (error as Error).message)
        result = await runPiLoop({ ...call, tools: [], executeTool: undefined }, gateway, model)
      }
      span.setAttribute('llm.stop_reason', 'stop')
      if (span.isRecording()) span.setAttribute(OI.OUTPUT, clip(result.content, 2000))
      return result
    },
  )
}
