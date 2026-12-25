/**
 * 路线图的「第几公里」:切段、截出某一段的线、找离手指最近的是哪一段、摆公里标。
 * 都是纯计算,不碰页面,测试在 scripts/test-route-map.ts。
 */
import { pace } from './format'
import type { XY } from './route-view'
import type { ActivityRoute } from './types'

/** 最后剩的零头短于这个数就并进前一公里,不单独成段。 */
const TAIL_MIN_METERS = 100
/** 相邻公里标沿路线至少隔多少像素,太密了读不清。 */
const MARK_GAP_PX = 52
/** 两个标之间、标和起终点之间的直线距离,再近就叠上了。 */
const MARK_CLEAR_PX = 20
/** 一屏最多几个。 */
const MARK_MAX = 12
/** 没有「每 2 公里」这一档:配速柱下面标的是 5、10、15,两边对得上才好找。 */
const MARK_STEPS = [1, 5, 10, 20, 50]

export interface RouteSegment {
  /** 第几公里;最后不足 1 公里的那段为 null。 */
  kilometer: number | null
  /** 秒/公里;没有就是 null,不拿总时长去倒推(手表暂停过的话会差得离谱)。 */
  pace: number | null
  heartRate: number | null
  /** 在路线上的起止里程,米。 */
  from: number
  to: number
}

export function buildSegments({ along, splits }: Pick<ActivityRoute, 'along' | 'splits'>): RouteSegment[] {
  const total = along[along.length - 1] ?? 0
  const segments: RouteSegment[] = []
  let from = 0
  for (const split of splits) {
    const to = Math.min(from + split.distance, total)
    if (to <= from) break
    segments.push({ kilometer: split.kilometer, pace: split.pace > 0 ? split.pace : null, heartRate: split.heartRate, from, to })
    from = to
  }
  const last = segments[segments.length - 1]
  if (!last) return []
  if (total - from >= TAIL_MIN_METERS) segments.push({ kilometer: null, pace: null, heartRate: null, from, to: total })
  else last.to = total
  // 只有一段就等于整条路线,没什么可挑的
  return segments.length > 1 ? segments : []
}

/** 里程 → 在第几个点之后、走了多大比例。 */
function seek(along: number[], meters: number): { index: number; ratio: number } {
  let low = 0
  let high = along.length - 1
  while (high - low > 1) {
    const middle = (low + high) >> 1
    if (along[middle] <= meters) low = middle
    else high = middle
  }
  const span = along[high] - along[low]
  return { index: low, ratio: span > 0 ? Math.max(0, Math.min(1, (meters - along[low]) / span)) : 0 }
}

const mix = (a: XY, b: XY, ratio: number): XY => [a[0] + (b[0] - a[0]) * ratio, a[1] + (b[1] - a[1]) * ratio]

/** 某个里程落在哪。line 和 along 一一对应,世界坐标和像素都能用。 */
export function pointAt(line: XY[], along: number[], meters: number): XY {
  const { index, ratio } = seek(along, meters)
  return mix(line[index], line[Math.min(index + 1, line.length - 1)], ratio)
}

/** 截出一段线,两头按里程补点,不会多出或少掉半截。 */
export function sliceLine(line: XY[], along: number[], from: number, to: number): XY[] {
  return [pointAt(line, along, from), ...line.filter((_, i) => along[i] > from && along[i] < to), pointAt(line, along, to)]
}

/** 离 (x, y) 最近的那段,以及隔了多少像素。来回跑重叠的地方取先跑到的。 */
export function locateSegment(pixels: XY[], along: number[], segments: RouteSegment[], [x, y]: XY): { index: number; distance: number } | null {
  let best = { distance: Infinity, meters: 0 }
  for (let i = 1; i < pixels.length; i++) {
    const [ax, ay] = pixels[i - 1]
    const [dx, dy] = [pixels[i][0] - ax, pixels[i][1] - ay]
    const length = dx * dx + dy * dy
    const ratio = length > 0 ? Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / length)) : 0
    const distance = Math.hypot(ax + dx * ratio - x, ay + dy * ratio - y)
    if (distance < best.distance) best = { distance, meters: along[i - 1] + (along[i] - along[i - 1]) * ratio }
  }
  const index = segments.findIndex(segment => best.meters <= segment.to)
  return index < 0 ? null : { index, distance: best.distance }
}

export interface KilometerMark {
  kilometer: number
  at: XY
}

/**
 * 路线上标几个公里数,标在那一公里跑完的地方。离得太近、或画面里太多(绕圈跑)就隔几公里标一个,
 * 放大后自然变密。画面外的不画。
 */
export function kilometerMarks(pixels: XY[], along: number[], segments: RouteSegment[], width: number, height: number): KilometerMark[] {
  let length = 0
  for (let i = 1; i < pixels.length; i++) length += Math.hypot(pixels[i][0] - pixels[i - 1][0], pixels[i][1] - pixels[i - 1][1])
  const pixelsPerKm = length / ((along[along.length - 1] || 1) / 1000)
  let marks: KilometerMark[] = []
  for (const step of MARK_STEPS) {
    if (step * pixelsPerKm < MARK_GAP_PX) continue
    const taken: XY[] = [pixels[0], pixels[pixels.length - 1]]
    marks = []
    for (const { kilometer, to } of segments) {
      if (!kilometer || kilometer % step) continue
      const at = pointAt(pixels, along, to)
      if (at[0] < 0 || at[0] > width || at[1] < 0 || at[1] > height) continue
      // 折返跑两趟叠在一起、或挨着起终点时会互相盖住,让后来的
      if (taken.some(other => Math.hypot(other[0] - at[0], other[1] - at[1]) < MARK_CLEAR_PX)) continue
      taken.push(at)
      marks.push({ kilometer, at })
    }
    if (marks.length <= MARK_MAX) break
  }
  return marks
}

/** 柱子多高(0~1):越快越高。个别定位跳点会快得离谱,按中位数封顶,免得把其余的都压扁。 */
export function barHeights(segments: RouteSegment[]): number[] {
  const speeds = segments.map(segment => (segment.pace ? 1 / segment.pace : 0))
  const known = speeds.filter(speed => speed > 0).sort((a, b) => a - b)
  if (!known.length) return speeds
  const cap = Math.min(known[known.length - 1], known[known.length >> 1] * 1.6)
  return speeds.map(speed => Math.min(1, speed / cap))
}

/** 一段的说明。骑行说时速,其余说配速并和全程平均比。 */
export function describeSegment(segment: RouteSegment, activity: ActivityRoute['activity']): { title: string; detail: string } {
  const title = segment.kilometer ? `第 ${segment.kilometer} 公里` : '最后不到 1 公里'
  if (!segment.pace) return { title, detail: '这段没有单独的配速' }
  const parts: string[] = []
  if (activity.type === 'cycling') {
    parts.push(`${(3600 / segment.pace).toFixed(1)} 公里/时`)
  } else {
    parts.push(pace(segment.pace))
    if (activity.averagePace) {
      const gap = Math.round(segment.pace) - Math.round(activity.averagePace)
      parts.push(Math.abs(gap) < 5 ? '和平均差不多' : `比平均${gap > 0 ? '慢' : '快'} ${gapText(Math.abs(gap))}`)
    }
  }
  if (segment.heartRate) parts.push(`心率 ${segment.heartRate}`)
  return { title, detail: parts.join(' · ') }
}

const gapText = (seconds: number) =>
  seconds < 60 ? `${seconds} 秒` : `${Math.floor(seconds / 60)} 分${seconds % 60 ? ` ${seconds % 60} 秒` : '钟'}`
