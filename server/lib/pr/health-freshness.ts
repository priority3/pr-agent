/**
 * 身体数据到了没有:区分「今天手机还没上报」和「上报了,但里面没有睡眠」。
 *
 * Reason: 这些数据只在他手机的「健康」里,服务器没法主动去拉,只能等手机发。还没发上来时,
 * 昨晚睡得怎样其实是未知的,说成「没有记录、是不是没戴表」就冤枉人了。
 */
import { getHealthWindow, type HealthDailyMetricContext } from './health'
import { shanghaiDate } from './shanghai-time'

/** 聊天页「同步身体数据」按钮要打开的 iOS 快捷指令名。 */
const DEFAULT_SHORTCUT_NAME = 'RunPaceFlow健康上报'

export function healthShortcutName(): string {
  return (process.env.HEALTH_SHORTCUT_NAME ?? '').trim() || DEFAULT_SHORTCUT_NAME
}

/** 这条记录里有哪几项读数(中文字段名,不含数值)。 */
export function receivedLabels(metric: HealthDailyMetricContext): string[] {
  const fields: Array<[string, number | null]> = [
    ['睡眠', metric.sleepMinutes],
    ['HRV', metric.hrv],
    ['静息心率', metric.restingHr],
    ['步数', metric.steps],
    ['环境音量', metric.envAudioDb],
  ]
  return fields.filter(([, value]) => value != null).map(([label]) => label)
}

export interface HealthFreshness {
  today: string
  receivedToday: boolean
  /** 今天收到了哪几项。 */
  received: string[]
  /** 最近一次有读数的日期;30 天内都没有则为 null。 */
  latestDate: string | null
}

export async function getHealthFreshness(today = shanghaiDate()): Promise<HealthFreshness> {
  const [latest] = await getHealthWindow(today, 30)
  const receivedToday = latest?.date === today
  return { today, receivedToday, received: receivedToday ? receivedLabels(latest) : [], latestDate: latest?.date ?? null }
}

/** 给模型看的到达情况。 */
export function freshnessLine(freshness: HealthFreshness): string {
  if (freshness.receivedToday) return `- 今天手机已上报，收到：${freshness.received.join('、')}`
  const last = freshness.latestDate ? `最近一次收到的是 ${freshness.latestDate} 的数据` : '最近 30 天都没收到过'
  return `- 今天手机还没上报（${last}），所以昨晚睡得怎样、今天走了多少还不知道，不等于没戴表。这些数据你没法主动去拉，要他在 iPhone 上点消息下面的「同步身体数据」；他问起才说，没问别提`
}

/** 他这句话是不是在问身体数据。 */
export function asksAboutBody(message: string): boolean {
  return /睡(?!前|衣)|恢复(得|状态|数据|情况)|HRV|静息心率|步数|多少步|身体数据|健康数据/i.test(message)
}
