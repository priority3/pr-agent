/**
 * 上海时区的日期/时刻换算。
 *
 * Reason: 数据按 Asia/Shanghai 的「哪一天」归档,而 Date 的 getHours()/toISOString() 跟着
 * 进程时区或 UTC 走 —— 容器时区一变,6:30 的晨跑就会被说成夜跑。凡是要讲给用户听的
 * 日期和时段,都从这里取,不依赖部署环境。
 */
const DATE_FORMAT = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' })
const CLOCK_FORMAT = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Shanghai',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
})

/** YYYY-MM-DD;缺省为今天。 */
export function shanghaiDate(value: Date = new Date()): string {
  return DATE_FORMAT.format(value)
}

/** HH:mm。 */
export function shanghaiClock(value: Date): string {
  return CLOCK_FORMAT.format(value)
}

/** 时段说法(清晨/上午/…)。 */
export function timeOfDayLabel(value: Date): string {
  const hour = Number(shanghaiClock(value).slice(0, 2))
  if (hour >= 5 && hour < 9) return '清晨'
  if (hour >= 9 && hour < 12) return '上午'
  if (hour >= 12 && hour < 14) return '午间'
  if (hour >= 14 && hour < 18) return '下午'
  if (hour >= 18 && hour < 22) return '晚间'
  return '夜间'
}

/** 某一天(YYYY-MM-DD)在上海时区的起止时刻,左闭右开。 */
export function shanghaiDayRange(date: string): { start: Date; end: Date } {
  const start = new Date(`${date}T00:00:00+08:00`)
  return { start, end: new Date(start.getTime() + 86_400_000) }
}

/** 在 YYYY-MM-DD 上加减天数。 */
export function shiftDate(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10)
}
