/**
 * Event Plane 的统一事件契约（一期）。
 *
 * 设计依据（重构方案）：
 * - append-only 事件流是会话的审计与回放契约：模型可见内容、工具、评审、落库全部
 *   经 emit() 留痕；`deriveMessages` 提供从事件流重建模型上下文的纯函数能力。
 *   注意：当前运行时 loop 的输入仍由 chat.ts 拼装后交给 pi，事件流是旁路审计层，
 *   不是 session.prompt() 的唯一真相源（见 docs/events.md 第 10 节）。
 * - 三态 surface：压缩/截断/重写只改可见性，不删除，审计侧永远能回答
 *   「模型当时看到了什么」。
 * - 租户与主体字段现在就定死（运行时先单租户），避免 agent-server 化时全表回填。
 * - clientProject 的 view 白名单在多租户下是安全边界：健康数据、记忆、图片、
 *   模型原文只给 admin 视图，客户端永远拿脱敏投影。
 *
 * 不引 MQ / Redis / 外部包；存储就是既有 SQLite 里的一张表。
 */

/** 会话内单调递增的序号；跨会话不保证连续。 */
export type Seq = number

/** current = 模型可见；shadowed = 被压缩/重写遮蔽但保留；log_only = 只进审计流。 */
export type Surface = 'current' | 'shadowed' | 'log_only'

/**
 * model = 会进入 LLM 上下文；client = 可投影给客户端；admin = 原文/敏感载荷。
 * clientProject 只放 visibility=client 的字段，admin 视图才给原文。
 */
export type Visibility = 'model' | 'client' | 'admin'

/** 客户端投影视图。 */
export type ClientView = 'client' | 'admin'

/** 统一生命周期事件表：pi 的 loop 切点只是它的子集。 */
export const PR_EVENT_TYPES = [
  'session.started',
  'context.assembled',
  'model.visible',
  'tool.called',
  'tool.completed',
  'model.completed',
  'evaluation.completed',
  'rewrite.requested',
  'output.persisted',
  'run.failed',
  'hook.failed',
  // 二期：旁路链路与配置事件
  'config.changed',
  'job.scheduled',
  'job.completed',
  'observation.registered',
  'observation.completed',
  // pi 1.6 原生 provider 生命周期（内联扩展桥出，admin-only / log_only）
  'provider.request',
  'provider.response',
  'run.settled',
] as const

export type PrEventType = (typeof PR_EVENT_TYPES)[number]

/**
 * 事件 envelope。payload 只放结构化 JSON，禁止塞 base64 图片字节
 * （docs/test-cases.md 的「图片绝不入 span」隐私边界在这里落到存储层）。
 */
export interface PrEvent {
  id: string
  /** 多租户字段；一期运行时填常量占位，schema 已按多租户定死。 */
  tenantId: string
  principalId: string
  sessionId: string
  runId: string
  seq: Seq
  type: PrEventType
  surface: Surface
  visibility: Visibility
  /** 血缘：触发本事件的父事件序号 + 子 Agent/子流程深度。 */
  parentSeq: Seq | null
  depth: number
  payload: Record<string, unknown>
  createdAt: Date
}

/** emit 的入参（seq / id / createdAt 由存储层分配）。 */
export interface EmitInput {
  tenantId?: string
  principalId?: string
  sessionId: string
  runId: string
  type: PrEventType
  /** 缺省 current；压缩/重写时用 shadowed，纯审计用 log_only。 */
  surface?: Surface
  /** 缺省 client；含模型原文/健康数据/记忆时显式给 admin 或 model。 */
  visibility?: Visibility
  parentSeq?: Seq | null
  depth?: number
  payload?: Record<string, unknown>
  /**
   * 幂等键：同一 dedupeKey 只写一次，重复调用返回已有事件。
   * 定时任务按 (job, period) 原子占位，跨实例共享同一 DB 时天然幂等
   * —— 这是替代 `PR_SCHEDULER=off` 全局开关的第一步。
   */
  dedupeKey?: string
}

/** 一期运行时单租户常量；agent-server 化时由宿主钩子按轮注入真实值。 */
export const DEFAULT_TENANT_ID = 'default'
export const DEFAULT_PRINCIPAL_ID = 'owner'

/**
 * clientProject 的白名单：只有这些事件类型允许出现在客户端投影里，
 * 且投影函数会逐字段裁剪（原文/图片/密钥一律不出）。
 */
export const CLIENT_VISIBLE_TYPES: ReadonlySet<PrEventType> = new Set<PrEventType>([
  'session.started',
  'context.assembled',
  'tool.called',
  'tool.completed',
  'model.completed',
  'evaluation.completed',
  'output.persisted',
  'run.failed',
  'config.changed',
  'job.scheduled',
  'job.completed',
])

/** 客户端可见载荷字段白名单（按事件类型）。 */
export const CLIENT_PAYLOAD_FIELDS: Partial<Record<PrEventType, readonly string[]>> = {
  'session.started': ['threadId', 'trigger'],
  'context.assembled': ['blockKeys', 'providerOutcomes', 'historyTurns', 'byteLength'],
  'tool.called': ['name'],
  'tool.completed': ['name', 'ok', 'byteLength'],
  'model.completed': ['model', 'provider', 'length', 'usage'],
  'evaluation.completed': ['attempt', 'passed', 'warnings'],
  'output.persisted': ['attempts', 'toolCallCount', 'model', 'provider'],
  'run.failed': ['error'],
  'config.changed': ['key', 'source'],
  'job.scheduled': ['job', 'scheduledFor'],
  'job.completed': ['job', 'ok'],
}

/** 派生出的 LLM 消息（deriveMessages 的输出，与 pi 的 Message 形状对齐）。 */
export interface DerivedMessage {
  role: 'user' | 'assistant' | 'tool'
  content: string
  seq: Seq
  /** 来源事件序号，便于事件流 diff 精确归因。 */
  originSeq?: Seq
}
