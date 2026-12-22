/**
 * 健康上报的解析:把快捷指令发来的内容变成可入库的指标,并说清每一项收没收到。
 *
 * Reason: 快捷指令拼出来的是「给人看的文本」,格式跟着手机语言走 —— 中文系统下睡眠阶段是
 * 「核心睡眠」、时间是「2026年12月22日 23:10」、数值带单位。以前只认英文和纯数字,认不出时
 * 静默记成 0 或空,上报端还收到成功,坏了几个月都没人知道。
 */
import { deriveSleep, type DerivedSleep } from './health-derive'
import type { HealthDailyMetricInput } from './health'
import { shanghaiDate } from './shanghai-time'

/** 醒来距今超过这个时长,多半是没戴表、快捷指令又报了旧数据,不能当成昨晚。 */
const SLEEP_STALE_MS = 20 * 60 * 60 * 1000

const MOMENT =
  /(\d{4})\s*[-/.年]\s*(\d{1,2})\s*[-/.月]\s*(\d{1,2})[^\d]*?(上午|下午|凌晨|早上|中午|傍晚|晚上|am|pm)?\s*(?:(\d{1,2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?\s*(am|pm)?\s*(z|[+-]\d{2}:?\d{2})?)?\s*$/i

/** 时间文本 → 时刻;没写时区的按上海时间。认不出返回 null。 */
export function parseMoment(value: unknown): Date | null {
  if (typeof value !== 'string' || !value.trim()) return null
  const text = value.trim().replace(/(\d)T(\d)/, '$1 $2')
  const match = MOMENT.exec(text)
  let parsed: Date
  if (match) {
    // 2 月 31 日会被 Date 悄悄顺延成 3 月,先挡掉
    const calendar = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])))
    if (calendar.getUTCMonth() !== Number(match[2]) - 1 || calendar.getUTCDate() !== Number(match[3])) return null
    const period = (match[4] ?? match[8] ?? '').toLowerCase()
    let hour = Number(match[5] ?? 0)
    if (/下午|傍晚|晚上|pm/.test(period) && hour < 12) hour += 12
    else if (period === '中午' && hour < 11) hour += 12
    else if (/上午|凌晨|早上|am/.test(period) && hour === 12) hour = 0
    const pad = (part: string | number | undefined) => String(part ?? 0).padStart(2, '0')
    const offset = !match[9] ? '+08:00' : /^z$/i.test(match[9]) ? 'Z' : match[9].replace(/^(.\d{2}):?(\d{2})$/, '$1:$2')
    parsed = new Date(`${match[1]}-${pad(match[2])}-${pad(match[3])}T${pad(hour)}:${pad(match[6])}:${pad(match[7])}${offset}`)
  } else {
    // 英文系统:「Dec 22, 2026 at 11:10 PM」
    // Reason: Date 什么都敢猜,「昨晚」拼上时区会解析成公元 799 年;没有英文月份和四位年份就不交给它
    if (!/[a-z]{3}/i.test(text) || !/\b\d{4}\b/.test(text)) return null
    const english = text.replace(/\s+at\s+/i, ' ')
    parsed = new Date(/(gmt|utc|z|[+-]\d{2}:?\d{2})$/i.test(english) ? english : `${english} GMT+0800`)
  }
  return Number.isNaN(parsed.getTime()) ? null : parsed
}

/** 「62 毫秒」「7,213 步」→ 数值。含多个数字(比如多条样本没做汇总)时返回 null,不猜。 */
export function parseReading(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value !== 'string') return null
  const numbers = value.replace(/(\d)[,，](?=\d{3}(?!\d))/g, '$1').match(/-?\d+(?:\.\d+)?/g)
  return numbers?.length === 1 ? Number(numbers[0]) : null
}

/** 时长 → 分钟:纯数字按秒,也认「1:30:00」和「1小时30分钟」。 */
function parseDurationMinutes(text: string): number | undefined {
  const clock = /^(\d+):(\d{2}):(\d{2})$/.exec(text)
  if (clock) return Number(clock[1]) * 60 + Number(clock[2]) + Number(clock[3]) / 60
  const part = (unit: string) => Number(new RegExp(`(\\d+(?:\\.\\d+)?)\\s*(?:${unit})`, 'i').exec(text)?.[1] ?? 0)
  const minutes = /[a-z\u4e00-\u9fff]/i.test(text)
    ? part('小时|h') * 60 + part('分|min|m(?![a-z])') + part('秒|s') / 60
    : Number(text) / 60
  return Number.isFinite(minutes) && minutes > 0 ? minutes : undefined
}

interface SleepSegment {
  stage: string
  start: string
  end: string
  minutes?: number
}

function toSegment(stage: unknown, start: unknown, end: unknown, minutes?: number): SleepSegment {
  // 认得出的时间统一成 ISO,后续推导只面对一种格式;认不出的原样留着供排查
  const iso = (value: unknown) => parseMoment(value)?.toISOString() ?? String(value ?? '').trim()
  return { stage: String(stage ?? '').trim(), start: iso(start), end: iso(end), minutes }
}

/**
 * 睡眠分段:数组,或每行 `阶段|开始|结束|时长` 的文本。都没给返回 null。
 * Reason: 快捷指令拼文本远比拼嵌套 JSON 数组可靠,故两种都收。
 */
function readSegments(body: Record<string, unknown>): SleepSegment[] | null {
  if (Array.isArray(body.sleepSegments)) {
    return body.sleepSegments.map((item: Record<string, unknown> | null) =>
      toSegment(item?.stage, item?.start, item?.end, typeof item?.minutes === 'number' ? item.minutes : undefined),
    )
  }
  if (typeof body.sleepSegmentsText !== 'string') return null
  return body.sleepSegmentsText
    .split(/\r?\n/)
    .map(line => line.split('|').map(part => part.trim()))
    .filter(parts => parts[0])
    .map(([stage, start, end, duration = '']) => toSegment(stage, start, end, parseDurationMinutes(duration)))
}

export interface HealthUpload {
  metric: HealthDailyMetricInput
  /** 收到的 / 没带的 / 带了但认不出的字段名(中文),供回给手机和写日志。 */
  received: string[]
  missing: string[]
  unreadable: string[]
  sleepStale: boolean
  /** 给人看的一句话结果,快捷指令直接显示它。 */
  message: string
}

const isBlank = (value: unknown) => value == null || (typeof value === 'string' && !value.trim())

function sleepText(minutes: number): string {
  return `${Math.floor(minutes / 60)}小时${Math.round(minutes % 60)}分`
}

/** 解析一次上报;date 写了但不是合法日期时返回 null。 */
export function parseHealthUpload(body: Record<string, unknown>, now = new Date()): HealthUpload | null {
  const day = isBlank(body.date) ? now : parseMoment(body.date)
  if (!day) return null
  const date = shanghaiDate(day)

  const received: string[] = []
  const shown: string[] = []
  const missing: string[] = []
  const unreadable: string[] = []
  const note = (label: string, raw: unknown, value: number | null, text = String(value)) => {
    if (value != null) {
      received.push(label)
      shown.push(`${label} ${text}`)
    } else (isBlank(raw) ? missing : unreadable).push(label)
  }
  /** positive:0 没有意义的指标(心率、HRV…),0 等于没读到。 */
  const read = (label: string, raw: unknown, { positive = true, integer = false } = {}) => {
    const reading = parseReading(raw)
    const parsed = reading != null && integer ? Math.round(reading) : reading
    const empty = parsed === 0 && positive
    const value = empty ? null : parsed
    note(label, empty ? null : raw, value)
    return value
  }

  // 分段(推荐,服务端推导)优先;没有分段才用调用端算好的聚合值
  const segments = readSegments(body)
  const derived: DerivedSleep | null = segments?.length ? deriveSleep(segments, body.napSegments) : null
  const wakeMs = derived?.wakeTime ? Date.parse(derived.wakeTime) : NaN
  const sleepStale = Number.isFinite(wakeMs) && now.getTime() - wakeMs > SLEEP_STALE_MS
  const pick = (fromSegments: number | null | undefined, raw: unknown) =>
    sleepStale ? null : derived ? (fromSegments ?? null) : Math.round(parseReading(raw) ?? 0) || null
  const sleepMinutes = pick(derived?.sleepMinutes, body.sleepMinutes)
  if (!sleepStale) note('睡眠', segments?.length ? 'segments' : body.sleepMinutes, sleepMinutes, sleepText(sleepMinutes ?? 0))

  const hrv = read('HRV', body.hrv)
  const restingHr = read('静息心率', body.restingHr, { integer: true })
  const steps = read('步数', body.steps, { positive: false, integer: true })
  const envAudioDb = read('环境音量', body.audioAvgDb ?? body.envAudioDb ?? body.environmentalAudioDb)

  // 原始分段和派生细节(入睡/醒来/觉醒次数/小睡)一并存档,供对话引用和日后重算
  const payload = derived
    ? {
        sleepSegments: segments,
        napSegments: Array.isArray(body.napSegments) ? body.napSegments : [],
        audio: { avgDb: envAudioDb, maxDb: parseReading(body.audioMaxDb) },
        derived: {
          napMinutes: derived.napMinutes,
          coreMinutes: derived.coreMinutes,
          inBedMinutes: derived.inBedMinutes,
          awakeMinutes: derived.awakeMinutes,
          awakenings: derived.awakenings,
          bedtime: derived.bedtime,
          wakeTime: derived.wakeTime,
          stale: sleepStale,
        },
      }
    : (body.payload ?? null)

  const message = [
    received.length
      ? `已收到 ${date}：${shown.join('、')}。`
      : '这次没有收到任何可用的身体数据，没有保存。手机锁屏时快捷指令读不到「健康」，请解锁后再运行一次；还是空的话，检查快捷指令读取「健康」的权限。',
    sleepStale ? '睡眠是 20 小时以前的旧数据，没有当成昨晚。' : '',
    unreadable.length ? `带了但格式认不出：${unreadable.join('、')}。` : '',
    received.length && missing.length ? `没带：${missing.join('、')}。` : '',
  ].filter(Boolean).join('')

  return {
    metric: {
      date,
      sleepMinutes,
      deepSleepMinutes: pick(derived?.deepSleepMinutes, body.deepSleepMinutes),
      remSleepMinutes: pick(derived?.remSleepMinutes, body.remSleepMinutes),
      hrv,
      restingHr,
      steps,
      envAudioDb,
      source: typeof body.source === 'string' && body.source.trim() ? body.source.trim() : undefined,
      payload,
    },
    received,
    missing,
    unreadable,
    sleepStale,
    message,
  }
}
