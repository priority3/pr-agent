/** PR H5 对话页共享类型。 */

/**
 * 一条对话消息。
 * id 是稳定标识:服务端消息用服务端 id,本地新消息用 newId();
 * 列表 key、思考展开、流式打补丁、失败重试全部按 id 定位(不再依赖数组下标)。
 */
export interface Msg {
  id: string
  role: 'user' | 'assistant'
  content: string
  imageUrl?: string | null
  /** 这条消息发来的体检报告 */
  checkupId?: string | null
  /** 模型思考过程(流式收集);流式期间实时显示,出正文后收起成「已思考 Ns」胶囊 */
  thinking?: string
  thinkingSeconds?: number
  thinkingOpen?: boolean
  /** 手机今天还没上报身体数据:在这条回复下面给「同步身体数据」 */
  healthSync?: HealthSync | null
  /** 要在这条回复下面画出路线图的活动 */
  routeActivityIds?: string[]
  /** 该条 assistant 消息仍在流式接收中 */
  streaming?: boolean
  /** 工具调用提示(查数据中…),出正文后清除 */
  toolNote?: string | null
  /** 用户消息发送状态;failed 时气泡标红并给「重试」 */
  status?: 'sending' | 'sent' | 'failed'
  /** assistant 侧错误提示(服务端 4xx/5xx、流中断),用错误样式渲染 */
  error?: boolean
}

/** 要打开的 iOS 快捷指令 */
export interface HealthSync {
  shortcut: string
}

/** GET /api/pr/data/health-status */
export interface HealthStatus {
  receivedToday: boolean
  /** 收到的字段名,如 ['睡眠', '步数'] */
  received: string[]
}

export interface Thread {
  id: string
  title: string
  summary: string | null
  lastMessageAt: string | null
}

/** 历史消息加载三态:骨架 / 失败可重试 / 就绪(只有就绪且为空才显示欢迎语) */
export type HistoryState = 'loading' | 'error' | 'ready'

/** /api/pr/chat SSE 各事件的 data 载荷(按事件类型取用其中一部分) */
export interface StreamPayload {
  delta?: string
  name?: string
  message?: string
  threadId?: string
  answer?: string
  /** `local-rule` = 模型没接上,回的是兜底的话 */
  provider?: string
  /**
   * 本轮登记了「结果稍后回来」的观察(目前只有对话内同步会登记):
   * 前端据此进入一段较长的静默补拉窗口,把服务端随后写进本会话的消息显示出来。
   */
  activeWatch?: { kind: string } | null
  healthSync?: HealthSync | null
  routeActivityIds?: string[]
}

/** GET /api/pr/chat 返回的消息行 */
export interface ServerMsg {
  id?: string
  role: string
  content: string
  imageUrl?: string | null
  checkupId?: string | null
  healthSync?: HealthSync | null
  routeActivityIds?: string[]
}

/** 训练记录列表项(/api/pr/data/records) */
export interface RecordItem {
  id: string
  title: string
  type: string
  startTime: string
  distance: number
  duration: number
  averagePace: number | null
  averageHeartRate: number | null
  maxHeartRate: number | null
  elevationGain: number | null
  /** 已有当前有效的 PR 点评 */
  reviewed: boolean
}

/** 本周汇总:days 是周一~周日各天的里程(米) */
export interface WeekSummary {
  start: string
  count: number
  distance: number
  days: number[]
}

export interface SplitItem {
  kilometer: number
  duration: number
  pace: number
  distance: number
  averageHeartRate: number | null
}

export interface ActivityDetail {
  activity: RecordItem & { bestPace: number | null; calories: number | null; source: string; raceName: string | null }
  splits: SplitItem[]
  review: { content: string; createdAt: string; kind: string } | null
}

/** 单条的路线(/api/pr/data/records/:id/route) */
export interface ActivityRoute {
  activity: Pick<RecordItem, 'id' | 'type' | 'startTime' | 'distance' | 'duration' | 'averagePace'>
  /** [纬度, 经度],国际标准坐标,按时间顺序 */
  points: Array<[number, number]>
  /** 跑到每个点时一共多少米,和 points 一一对应 */
  along: number[]
  /** 每公里分段,从 0 米起首尾相接;pace 秒/公里 */
  splits: Array<{ kilometer: number; distance: number; pace: number; heartRate: number | null }>
}

/** 体检里的一项 */
export interface CheckupEntry {
  name: string
  value: string
  unit: string | null
  range: string | null
  flag: 'high' | 'low' | 'abnormal' | null
  /** 「高出上限 50%」;正常为 null */
  note: string | null
  serious: boolean
}

/** 一份体检报告(/api/pr/checkups/:id) */
export interface Checkup {
  id: string
  date: string | null
  total: number
  /** 可能有项目没读到的地方,如「PDF 第 2 页」;读全了为 null */
  unread: string | null
  outOfRange: CheckupEntry[]
  conclusions: string[]
  sections: Array<{ name: string; items: CheckupEntry[]; findings: Array<{ name: string; text: string }> }>
}

/** 设置页列表里的一份 */
export interface CheckupSummary {
  id: string
  date: string | null
  total: number
  unread: string | null
  outOfRange: number
}

/** 账号/数据概况(/api/pr/data/account) */
export interface AccountInfo {
  device: { createdAt: string; lastUsedAt: string | null; expiresAt: string } | null
  counts: { activities: number; splits: number; threads: number; memories: number }
  sources: { source: string; count: number; lastAt: string | null }[]
}
