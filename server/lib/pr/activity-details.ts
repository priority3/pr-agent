/**
 * 单次活动的细节:每公里分段 + 当时写下的复盘,供对话引用。
 *
 * Reason: 库里早有这两样,但对话只看得到「10 km、用时 55 分」,所以说不出
 * 「第 8 公里掉速、最后一公里又追回来」这种只有陪着跑过才知道的话。
 */
import { asc, eq } from 'drizzle-orm'

import { getActivitiesDb } from '@/lib/db/client'
import { splits } from '@/lib/db/schema'

import { getCurrentPrReview } from './review'
import { shanghaiDate } from './shanghai-time'

/** 分段超过这个数就按 5 公里一组,控制进上下文的长度。 */
const MAX_SINGLE_SPLITS = 15
const REVIEW_MAX_CHARS = 420

export interface ActivityDetails {
  splits: string | null
  review: string | null
}

interface SplitRow {
  kilometer: number
  pace: number
  distance: number
  averageHeartRate: number | null
}

function paceText(secPerKm: number): string {
  const total = Math.round(secPerKm)
  return `${Math.floor(total / 60)}'${String(total % 60).padStart(2, '0')}"`
}

/** 分段 → 一行文字。骑行按时速说,其余按配速说。 */
export function formatSplits(rows: SplitRow[], type: string): string | null {
  const valid = rows.filter(row => row.pace > 0 && row.distance > 0)
  if (!valid.length) return null
  const size = valid.length > MAX_SINGLE_SPLITS ? 5 : 1
  const parts: string[] = []
  for (let index = 0; index < valid.length; index += size) {
    const group = valid.slice(index, index + size)
    const meters = group.reduce((sum, row) => sum + row.distance, 0)
    // 按距离加权:最后一段常不足 1 公里,直接平均会被它带偏
    const pace = group.reduce((sum, row) => sum + row.pace * row.distance, 0) / meters
    const heartRates = group.flatMap(row => (row.averageHeartRate ? [row.averageHeartRate] : []))
    const heartRate = heartRates.length
      ? ` 心率${Math.round(heartRates.reduce((sum, value) => sum + value, 0) / heartRates.length)}`
      : ''
    const first = group[0].kilometer
    const last = group[group.length - 1].kilometer
    const speed = type === 'cycling' ? `${(3600 / pace).toFixed(1)}km/h` : paceText(pace)
    parts.push(`第${first === last ? first : `${first}-${last}`}公里 ${speed}${heartRate}`)
  }
  return parts.join('；')
}

export async function getActivityDetails(activityId: string, type: string): Promise<ActivityDetails> {
  const db = await getActivitiesDb()
  const [rows, review] = await Promise.all([
    db
      .select({
        kilometer: splits.kilometer,
        pace: splits.pace,
        distance: splits.distance,
        averageHeartRate: splits.averageHeartRate,
      })
      .from(splits)
      .where(eq(splits.activityId, activityId))
      .orderBy(asc(splits.kilometer)),
    getCurrentPrReview(activityId),
  ])
  // 模板复盘只是把数字重念一遍,没有增量信息,不占上下文。
  const written = review && !review.model.startsWith('rule-based') ? review : null
  const text = written?.content.replace(/[*#>`]/g, '').replace(/\s+/g, ' ').trim() ?? ''
  return {
    splits: formatSplits(rows, type),
    review: written
      ? `（写于 ${shanghaiDate(new Date(written.createdAt))}）${text.length > REVIEW_MAX_CHARS ? `${text.slice(0, REVIEW_MAX_CHARS)}…` : text}`
      : null,
  }
}
