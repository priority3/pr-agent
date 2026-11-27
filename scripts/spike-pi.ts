/**
 * pi SDK 接入 spike（不联网）：验证 headless createAgentSession + customTools 工具循环
 * + session.subscribe 事件桥 + 历史预填 + 最终文本提取 能在 Bun/TS 环境跑通。
 *
 * 运行：bun run scripts/spike-pi.ts
 * 用 pi 1.6 的 fauxProvider + ModelRuntime.registerProvider 注入两段假响应
 * （先工具调用、再正文），全程不发网络请求。
 */
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Type } from 'typebox'
import {
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
  createAgentSession,
} from '@earendil-works/pi-coding-agent'

import { createFauxRuntime, fauxAssistantMessage, fauxToolCall } from './eval/pi-faux'

const { runtime, model } = await createFauxRuntime([
  fauxAssistantMessage(fauxToolCall('query_weather', { city: '上海' })),
  fauxAssistantMessage('上海今天晴，22℃，适合跑个轻松跑。'),
])

const dir = mkdtempSync(join(tmpdir(), 'pi-spike-'))
const settingsManager = SettingsManager.inMemory({
  compaction: { enabled: false, reserveTokens: 0, keepRecentTokens: 1 },
  retry: { enabled: false },
} as never)
const sessionManager = SessionManager.inMemory()

// 历史预填（pi 的消息模型：role 为 user / assistant / toolResult）
sessionManager.appendMessage({
  role: 'user',
  content: '我们上次聊到周三跑间歇。',
  timestamp: Date.now(),
} as never)
sessionManager.appendMessage({
  role: 'assistant',
  content: [{ type: 'text', text: '记得，400 米 × 8。' }],
  api: model.api,
  provider: model.provider,
  model: model.id,
  usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
  stopReason: 'stop',
  timestamp: Date.now(),
} as never)

const loader = new DefaultResourceLoader({
  cwd: dir,
  agentDir: dir,
  noExtensions: true,
  noSkills: true,
  noPromptTemplates: true,
  noThemes: true,
  noContextFiles: true,
  systemPrompt: '你是用户专属的跑步教练，回答简短、具体。',
  skillsOverride: () => ({ skills: [], diagnostics: [] }),
})
await loader.reload()

let executed: unknown = null
const customTools = [
  {
    name: 'query_weather',
    label: 'query_weather',
    description: '查询某个城市今天的天气',
    parameters: Type.Object({ city: Type.String() }),
    async execute(_toolCallId: string, params: { city: string }) {
      executed = params
      return { content: [{ type: 'text', text: '晴 22℃' }], details: { ok: true } }
    },
  },
]

const created = await createAgentSession({
  cwd: dir,
  agentDir: dir,
  model,
  modelRuntime: runtime,
  settingsManager,
  sessionManager,
  resourceLoader: loader,
  noTools: 'builtin',
  customTools: customTools as never,
})
const session = created.session
await session.bindExtensions({
  abortHandler: () => void session.abort(),
  onError: e => console.warn('[spike] extension error', e),
})

const seen: string[] = []
let streamedText = ''
session.subscribe(event => {
  if (event.type === 'message_update') {
    const delta = event.assistantMessageEvent
    if (delta.type === 'text_delta') {
      streamedText += delta.delta
      seen.push(`text_delta:${delta.delta}`)
    } else if (delta.type === 'thinking_delta') seen.push('thinking_delta')
  } else if (event.type === 'tool_execution_start') seen.push(`tool_start:${event.toolName}`)
  else if (event.type === 'tool_execution_end') seen.push(`tool_end:${event.toolName}`)
  else if (event.type === 'turn_start') seen.push('turn_start')
  else if (event.type === 'agent_end') seen.push('agent_end')
})

await session.prompt('今天天气怎么样？')

function textOfPi(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((block): block is { type: string; text: string } =>
      Boolean(block) && (block as { type?: string }).type === 'text',
    )
    .map(block => block.text)
    .join('')
}
const finalText = session.messages
  .filter(m => m.role === 'assistant')
  .map(m => textOfPi((m as { content?: unknown }).content))
  .join('')

console.log('=== events ===')
console.log(seen.join('\n'))
console.log('=== executed tool args ===', JSON.stringify(executed))
console.log('=== streamed text ===', streamedText)
console.log('=== final text ===', finalText)
console.log('=== message count ===', session.messages.length)
session.dispose()

if (executed === null || !finalText.includes('适合跑')) {
  throw new Error('spike FAILED: tool loop or final answer missing')
}
console.log('=== SPIKE OK ===')
