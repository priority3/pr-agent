/**
 * waterfall 钩子宿主（分发语义借鉴 DeepSeek Harness 所用的 Cordis waterfall；
 * `(assembly, context, next)` 三参数与 assembly 命名是本项目自定，零外部依赖）。
 *
 * 定位：业务规则不进 pi。pi 只跑 loop，条件注入 / 硬校验 / 记忆蒸馏 /
 * 图片口径都在宿主侧这条链上 —— 这正是「内核可替换的秘密是依赖方向」。
 *
 * 三条工程约束：
 * - 标准三参数 `(assembly, context, next)`，按 order 注册，next 可拦截改写；
 * - **每轮重算**：钩子由 factory 每次装配重新生成，绝不缓存跨轮 / 跨租户状态
 *   （多租户下这是隔离保证：每轮从事件里的 tenant 上下文重算）；
 * - 硬超时 + 熔断隔离：单个钩子挂住或抛错不会拖垮整轮（现状「进程内同步
 *   死循环打掉整实例」的教训），失败记 log_only 事件后继续。
 */
import { emit } from './store'
import { DEFAULT_PRINCIPAL_ID, DEFAULT_TENANT_ID, type Seq } from './types'

/** 钩子上下文：租户/主体从事件里的上下文按轮注入，不从模块级缓存读。 */
export interface HookContext {
  sessionId: string
  runId: string
  /** 由宿主按轮注入；缺省回落单租户常量，绝不读取模块级缓存。 */
  tenantId?: string
  principalId?: string
  /** 第几轮装配（每次模型 run 从 0 起）。 */
  turn: number
  /** 触发本轮装配的父事件序号。 */
  parentSeq?: Seq | null
  [key: string]: unknown
}

export interface WaterfallHook<A> {
  name: string
  order: number
  /** 单个钩子硬超时，缺省 3000ms。 */
  timeoutMs?: number
  /** 失败时 'isolate'（记事件后继续）或 'throw'（硬校验需要拦住整轮）。 */
  onError?: 'isolate' | 'throw'
  /**
   * cordis waterfall 三参数签名。
   * - 想继续并拿到下游结果：`const nextAssembly = await next(); return rewrite(nextAssembly)`
   * - 想短路：不调 next，直接 return assembly（下游全部跳过）。
   */
  apply(assembly: A, context: HookContext, next: () => Promise<A>): Promise<A> | A
}

const DEFAULT_HOOK_TIMEOUT_MS = 3_000

/**
 * 硬校验失败标记：下游钩子 onError:'throw' 抛出的错误必须穿透整条链。
 * 否则上游钩子的 `await next()` 会把它当成自己的失败按默认 isolate 吞掉，
 * 硬校验就形同虚设（集成 smoke 抓到过）。
 */
export class HardHookError extends Error {
  readonly origin: string
  constructor(origin: string, message: string) {
    super(message)
    this.name = 'HardHookError'
    this.origin = origin
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`[hooks] ${label} 超时(${ms}ms)`)), ms)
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

export interface HookRunResult<A> {
  assembly: A
  /** 按执行顺序记录，供事件流 diff / 可观测性使用。 */
  applied: string[]
  failed: string[]
}

/**
 * 跑一条 waterfall 链。next 只允许调用一次；钩子抛错时按 onError 隔离或抛出。
 * 失败事件是 log_only + admin，不进模型上下文、不投影给客户端。
 */
export async function runWaterfall<A>(
  hooks: WaterfallHook<A>[],
  initial: A,
  context: HookContext,
  opts: { logHookFailures?: boolean } = {},
): Promise<HookRunResult<A>> {
  const sorted = [...hooks].sort((a, b) => a.order - b.order)
  const applied: string[] = []
  const failed: string[] = []

  const dispatch = async (index: number, assembly: A): Promise<A> => {
    if (index >= sorted.length) return assembly
    const hook = sorted[index]
    let nextCalled = false
    const next = async (): Promise<A> => {
      if (nextCalled) throw new Error(`[hooks] ${hook.name} 重复调用 next()`)
      nextCalled = true
      return dispatch(index + 1, assembly)
    }
    try {
      const result = await withTimeout(
        Promise.resolve(hook.apply(assembly, context, next)),
        hook.timeoutMs ?? DEFAULT_HOOK_TIMEOUT_MS,
        hook.name,
      )
      applied.push(hook.name)
      return result
    } catch (error) {
      failed.push(hook.name)
      const message = error instanceof Error ? error.message : String(error)
      // 下游的硬校验错误原样上抛，绝不被本层 isolate 吞掉
      if (error instanceof HardHookError) throw error
      if (hook.onError === 'throw') throw new HardHookError(hook.name, message)
      console.warn(`[hooks] ${hook.name} 失败，已隔离:`, message)
      if (opts.logHookFailures !== false) {
        await emit({
          tenantId: context.tenantId,
          principalId: context.principalId,
          sessionId: context.sessionId,
          runId: context.runId,
          type: 'hook.failed',
          surface: 'log_only',
          visibility: 'admin',
          parentSeq: context.parentSeq ?? null,
          payload: { hook: hook.name, error: message, turn: context.turn },
        }).catch(() => {})
      }
      // 隔离后继续下游；若这个钩子从未调用 next，需要手动推进到下一个
      return nextCalled ? assembly : dispatch(index + 1, assembly)
    }
  }

  const assembly = await dispatch(0, initial)
  return { assembly, applied, failed }
}

/**
 * 每轮重算的钩子宿主：factory 在每次 assemble() 时重新调用，
 * 钩子实例与闭包状态不跨轮、不跨租户复用。
 */
export function createHookHost<A>(factory: (context: HookContext) => WaterfallHook<A>[]) {
  return {
    async assemble(initial: A, context: HookContext): Promise<HookRunResult<A>> {
      const ctx: HookContext = {
        ...context,
        tenantId: context.tenantId ?? DEFAULT_TENANT_ID,
        principalId: context.principalId ?? DEFAULT_PRINCIPAL_ID,
      }
      return runWaterfall(factory(ctx), initial, ctx)
    },
  }
}

/** 把 ContextProvider 的条件注入点升格成钩子的通用适配器。 */
export function hookFromPredicate<A>(
  name: string,
  order: number,
  predicate: (assembly: A, context: HookContext) => boolean,
  rewrite: (assembly: A, context: HookContext) => A,
  opts: Pick<WaterfallHook<A>, 'timeoutMs' | 'onError'> = {},
): WaterfallHook<A> {
  return {
    name,
    order,
    ...opts,
    async apply(assembly, context, next) {
      // 先让下游跑完，再按条件改写（waterfall 的经典「后置改写」用法）
      const downstream = await next()
      return predicate(downstream, context) ? rewrite(downstream, context) : downstream
    },
  }
}
