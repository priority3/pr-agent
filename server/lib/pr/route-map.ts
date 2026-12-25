/**
 * 某次运动的路线(聊天里的路线图用)。
 *
 * 坐标只走「页面 → 接口」这一条路,不进模型上下文:模型看一串经纬度也看不出跑了哪儿,
 * 白占几千字,还把住址附近的位置发给了模型服务。
 */
import { asc, eq } from 'drizzle-orm'

import { getActivitiesDb } from '@/lib/db/client'
import { activities, splits } from '@/lib/db/schema'
import { calculateDistance } from '@/lib/utils'

import { gcj02ToWgs84 } from './gcj02'

export interface RouteSplit {
  kilometer: number
  /** 米;基本是 1000,定位断过的地方会偏大或偏小 */
  distance: number
  /** 秒/公里 */
  pace: number
  heartRate: number | null
}

export interface ActivityRoute {
  activity: {
    id: string
    type: string
    startTime: string
    distance: number
    duration: number
    averagePace: number | null
  }
  /** WGS-84,[lat, lng],按时间顺序。 */
  points: Array<[number, number]>
  /** 跑到每个点时一共多少米,和 points 一一对应。 */
  along: number[]
  /** 每公里分段,从 0 米起首尾相接;没有就是空数组。 */
  splits: RouteSplit[]
}

/** 发给页面的点数上限:全屏放大到街道级别时,半马约 15 米一个点,够贴着路走。 */
const MAX_POINTS = 1500

/** 给出 GCJ-02 坐标的数据源;其余(Strava、手工导入的 GPX)都是 WGS-84。 */
const GCJ02_SOURCES = new Set(['keep'])

/** 小数点后 6 位约 0.1 米,再多没有意义。 */
const round = (value: number) => Math.round(value * 1e6) / 1e6

interface RawPoint {
  lat: number
  lng: number
}

/** 越界坐标不要;手表没定上位时会记成 (0, 0),混进来会把地图拉成半个地球。 */
const isUsable = ({ lat, lng }: RawPoint) => Math.abs(lat) <= 90 && Math.abs(lng) <= 180 && !(lat === 0 && lng === 0)

/** 库里预先抽稀好的坐标 JSON。坏数据跳过,不抛。 */
function parseCoordinates(raw: string | null): RawPoint[] {
  let list: unknown
  try {
    list = JSON.parse(raw ?? '')
  } catch {
    return []
  }
  if (!Array.isArray(list)) return []
  return list.flatMap(item => {
    if (!Array.isArray(item)) return []
    const [lat, lng] = item
    return typeof lat === 'number' && typeof lng === 'number' && isUsable({ lat, lng }) ? [{ lat, lng }] : []
  })
}

/** 同步时存下的完整轨迹。写法和 ingest/parser.ts 抽稀时认的一致。 */
function parseGpxPoints(gpx: string | null): RawPoint[] {
  const points: RawPoint[] = []
  for (const match of (gpx ?? '').matchAll(/<trkpt\s+lat=["']([^"']+)["']\s+lon=["']([^"']+)["']/gi)) {
    const point = { lat: Number.parseFloat(match[1]), lng: Number.parseFloat(match[2]) }
    if (isUsable(point)) points.push(point)
  }
  return points
}

/**
 * 路线上的点 + 跑到每个点时的里程。
 *
 * Reason: 里程要按完整轨迹累加。每公里分段就是这么切出来的,而抽稀过的线抄了近路,拿它量,
 * 半马跑到后面会差出两三百米,「第 16 公里」就标到别的路上去了。没有完整轨迹时才退回抽稀的。
 */
export function buildTrack(gpx: string | null, coordinates: string | null, source: string): Pick<ActivityRoute, 'points' | 'along'> {
  const full = parseGpxPoints(gpx)
  const raw = full.length >= 2 ? full : parseCoordinates(coordinates)
  const step = Math.ceil(raw.length / MAX_POINTS)
  const points: Array<[number, number]> = []
  const along: number[] = []
  let meters = 0
  raw.forEach((point, index) => {
    const previous = raw[index - 1]
    if (previous) meters += calculateDistance({ lat: previous.lat, lon: previous.lng }, { lat: point.lat, lon: point.lng })
    // 终点一定要留,不然少画最后几步
    if (index % step !== 0 && index !== raw.length - 1) return
    const { lat, lng } = GCJ02_SOURCES.has(source) ? gcj02ToWgs84(point) : point
    points.push([round(lat), round(lng)])
    along.push(Math.round(meters * 10) / 10)
  })
  return { points, along }
}

async function listRouteSplits(activityId: string): Promise<RouteSplit[]> {
  const db = await getActivitiesDb()
  const rows = await db
    .select({ kilometer: splits.kilometer, distance: splits.distance, pace: splits.pace, heartRate: splits.averageHeartRate })
    .from(splits)
    .where(eq(splits.activityId, activityId))
    .orderBy(asc(splits.kilometer))
  // Reason: 轨迹没带时间时,同步会拿全程平均配速把每公里填成一样的。那不是真的每公里配速,不给看
  if (rows.length > 1 && rows.every(row => row.pace === rows[0].pace)) return []
  return rows
}

/** 没有这条记录、或它没有轨迹(少于两个点画不成线)→ null。 */
export async function getActivityRoute(id: string): Promise<ActivityRoute | null> {
  const db = await getActivitiesDb()
  const [row] = await db
    .select({
      id: activities.id,
      type: activities.type,
      source: activities.source,
      startTime: activities.startTime,
      distance: activities.distance,
      duration: activities.duration,
      averagePace: activities.averagePace,
      routeCoordinates: activities.routeCoordinates,
      gpxData: activities.gpxData,
    })
    .from(activities)
    .where(eq(activities.id, id))
    .limit(1)
  if (!row) return null
  const { source, routeCoordinates, gpxData, startTime, ...activity } = row
  const track = buildTrack(gpxData, routeCoordinates, source)
  if (track.points.length < 2) return null
  return { activity: { ...activity, startTime: startTime.toISOString() }, ...track, splits: await listRouteSplits(id) }
}
