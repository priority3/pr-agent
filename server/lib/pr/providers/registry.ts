/**
 * Provider 注册表 + 统一装配。
 *
 * 新增一路上下文的全部动作:providers/ 下建一个文件,在 PR_CONTEXT_PROVIDERS
 * 里加一行。加载(并行/超时/降级)、渲染顺序、工具聚合、结果观测都在这里统一处理,
 * chat.ts 与 prompt 模板不再随数据源增减而改。
 */
import { createHookHost, type WaterfallHook } from '@/lib/events'

import type { PrModelToolSpec } from '../model'

import { activitiesProvider } from './activities'
import { checkupProvider } from './checkup'
import { environmentProvider } from './environment'
import { healthProvider } from './health'
import { knowledgeProvider } from './knowledge'
import { memoryProvider } from './memory'
import { profileProvider } from './profile'
import { raceGoalsProvider } from './race-goals'
import { routeMapProvider } from './route-map'
import { syncProvider } from './sync'
import { wardrobeProvider } from './wardrobe'
import { webSearchProvider } from './web-search'
import type { ChatContextInput, ContextBlock, ContextProvider } from './types'

export const PR_CONTEXT_PROVIDERS: ContextProvider[] = [
  memoryProvider,
  profileProvider,
  knowledgeProvider,
  healthProvider,
  checkupProvider,
  activitiesProvider,
  raceGoalsProvider,
  environmentProvider,
  wardrobeProvider,
  // 只提供工具、不产出上下文区块(load 恒为 null),排在最后。
  syncProvider,
  webSearchProvider,
  routeMapProvider,
]

/** 单个 provider 的装配结果观测(写进 build_context 快照,接管原 discardedContext 语义)。 */
export interface ProviderOutcome {
  key: string
  ok: boolean
  ms: number
  /** 失败/超时原因;成功时缺省。 */
  discarded?: string
}

const PROVIDER_TIMEOUT_MS = 5000

/**
 * 宿主侧 waterfall 装配面：条件注入 / 硬校验 / 记忆蒸馏 / 图片口径都挂这里，
 * 业务规则不进 pi。钩子由 createHookHost 每轮重新生成，不缓存跨轮 / 跨租户状态。
 */
export interface ContextAssembly {
  input: ChatContextInput
  blocks: ContextBlock[]
  outcomes: ProviderOutcome[]
}

export const PR_CONTEXT_HOOKS: WaterfallHook<ContextAssembly>[] = [
  {
    // 已有的 `relevant` 条件注入点升格成钩子：即便 provider 判定漂移，
    // 也在这里按本轮 input 复核一次，把不该出现的区块挡在模型上下文之外。
    name: 'provider-relevance-guard',
    order: 10,
    async apply(assembly, _context, next) {
      const downstream = await next()
      const allowed = new Set(
        PR_CONTEXT_PROVIDERS.filter(provider => provider.relevant?.(assembly.input) ?? true).map(p => p.key),
      )
      return {
        ...downstream,
        blocks: downstream.blocks.filter(block => allowed.has(block.key)),
      }
    },
  },
]

/** 业务侧注册装配钩子（二期把 evaluator 硬校验 / 条件口径逐步挪到这里）。 */
export function registerContextHook(hook: WaterfallHook<ContextAssembly>): void {
  PR_CONTEXT_HOOKS.push(hook)
  PR_CONTEXT_HOOKS.sort((a, b) => a.order - b.order)
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} 超时(${ms}ms)`)), ms)
    promise.then(
      value => {
        clearTimeout(timer)
        resolve(value)
      },
      error => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}

/**
 * 并行装配所有相关 provider;任一失败/超时只丢弃自己的区块并记录 outcome,
 * 不影响其他区块(沿用原来每路 `.catch(() => [])` 的独立降级语义,但统一收口)。
 */
export async function loadContextBlocks(
  input: ChatContextInput,
): Promise<{ blocks: ContextBlock[]; outcomes: ProviderOutcome[] }> {
  const active = PR_CONTEXT_PROVIDERS.filter(provider => provider.relevant?.(input) ?? true)
  const settled = await Promise.all(
    active.map(async provider => {
      const started = Date.now()
      try {
        const block = await withTimeout(provider.load(input), PROVIDER_TIMEOUT_MS, provider.key)
        return { provider, block, ms: Date.now() - started, error: null as string | null }
      } catch (error) {
        return { provider, block: null, ms: Date.now() - started, error: (error as Error).message }
      }
    }),
  )

  const blocks = settled
    .filter(item => item.block !== null)
    .sort((a, b) => a.provider.priority - b.provider.priority)
    .map(item => item.block as ContextBlock)
  const outcomes: ProviderOutcome[] = settled.map(item => ({
    key: item.provider.key,
    ok: item.block !== null,
    ms: item.ms,
    ...(item.error ? { discarded: item.error } : {}),
  }))

  // 装配结果过一遍宿主侧 waterfall：钩子按 order 拦截改写，单钩子超时/抛错被隔离，
  // 每轮从 input 重算租户上下文（pi 不参与业务规则，依赖方向保持单向）。
  const host = createHookHost<ContextAssembly>(() => PR_CONTEXT_HOOKS.map(hook => ({ ...hook })))
  const { assembly } = await host.assemble(
    { input, blocks, outcomes },
    {
      sessionId: input.sessionId ?? 'context-assembly',
      runId: input.runId ?? input.sessionId ?? 'context-assembly',
      tenantId: input.tenantId,
      principalId: input.principalId,
      turn: 0,
    },
  )
  return { blocks: assembly.blocks, outcomes: assembly.outcomes }
}

/** 所有 provider 自带工具的聚合清单(给模型);此刻用不了的不列,免得模型答应下来又做不到。 */
export async function providerTools(): Promise<PrModelToolSpec[]> {
  const lists = await Promise.all(PR_CONTEXT_PROVIDERS.map(async provider =>
    (await provider.available?.().catch(() => false)) === false ? [] : provider.tools ?? []))
  return lists.flat()
}

/** 按工具名路由到所属 provider 执行;未知工具返回错误 JSON(让模型能继续)。 */
export async function executeProviderTool(name: string, input: unknown): Promise<string> {
  for (const provider of PR_CONTEXT_PROVIDERS) {
    if (provider.executeTool && provider.tools?.some(tool => tool.name === name)) {
      return provider.executeTool(name, input)
    }
  }
  return JSON.stringify({ error: `未知工具:${name}` })
}
