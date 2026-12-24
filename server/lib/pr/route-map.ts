/**
 * 某次运动的路线(聊天里的路线图用)。
 *
 * 坐标只走「页面 → 接口」这一条路,不进模型上下文:模型看一串经纬度也看不出跑了哪儿,
 * 白占几千字,还把住址附近的位置发给了模型服务。
 */
import { eq } from 'drizzle-orm'

import { getActivitiesDb } from '@/lib/db/client'
import { activities } from '@/lib/db/schema'

import { gcj02ToWgs84 } from './gcj02'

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
}

/** 给出 GCJ-02 坐标的数据源;其余(Strava、手工导入的 GPX)都是 WGS-84。 */
const GCJ02_SOURCES = new Set(['keep'])

/** 小数点后 6 位约 0.1 米,再多没有意义。 */
const round = (value: number) => Math.round(value * 1e6) / 1e6

/** 坏数据、越界坐标一律跳过,不抛。 */
export function parseRoutePoints(raw: string | null, source: string): Array<[number, number]> {
  let list: unknown
  try {
    list = JSON.parse(raw ?? '')
  } catch {
    return []
  }
  if (!Array.isArray(list)) return []
  const points: Array<[number, number]> = []
  for (const item of list) {
    if (!Array.isArray(item)) continue
    const [lat, lng] = item
    if (typeof lat !== 'number' || typeof lng !== 'number' || !(Math.abs(lat) <= 90) || !(Math.abs(lng) <= 180)) continue
    // Reason: 手表没定上位时会记成 (0, 0),混进来会把地图拉成半个地球
    if (lat === 0 && lng === 0) continue
    const point = GCJ02_SOURCES.has(source) ? gcj02ToWgs84({ lat, lng }) : { lat, lng }
    points.push([round(point.lat), round(point.lng)])
  }
  return points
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
    })
    .from(activities)
    .where(eq(activities.id, id))
    .limit(1)
  if (!row) return null
  const { source, routeCoordinates, startTime, ...activity } = row
  const points = parseRoutePoints(routeCoordinates, source)
  return points.length < 2 ? null : { activity: { ...activity, startTime: startTime.toISOString() }, points }
}
