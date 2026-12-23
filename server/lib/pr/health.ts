import { and, desc, eq, gt, lte, sql } from 'drizzle-orm'

import { getActivitiesDb } from '@/lib/db/client'
import { healthDailyMetrics } from '@/lib/db/schema'
import { generateId } from '@/lib/utils'

import { shiftDate } from './shanghai-time'

export interface HealthDailyMetricInput {
  date: string
  sleepMinutes?: number | null
  deepSleepMinutes?: number | null
  remSleepMinutes?: number | null
  hrv?: number | null
  restingHr?: number | null
  steps?: number | null
  envAudioDb?: number | null
  source?: string
  payload?: unknown
}

export interface HealthDailyMetricContext {
  id: string
  date: string
  sleepMinutes: number | null
  deepSleepMinutes: number | null
  remSleepMinutes: number | null
  hrv: number | null
  restingHr: number | null
  steps: number | null
  envAudioDb: number | null
  source: string
  payload: unknown
  recoveryLabel: 'good' | 'okay' | 'poor' | 'unknown'
}

/** 恢复评级的中文说法。给模型的文字一律用它,写英文的话模型会原样说给他听(「恢复评级 poor」)。 */
export const RECOVERY_TEXT: Record<HealthDailyMetricContext['recoveryLabel'], string> = {
  good: '不错', okay: '一般', poor: '较差', unknown: '未知',
}

function recoveryLabel(input: {
  sleepMinutes: number | null
  hrv: number | null
  restingHr: number | null
}) {
  // 睡眠是恢复标签的锚点:没有睡眠数据就无法判定恢复(避免把"没戴表"误判成 poor)。
  if (input.sleepMinutes == null) return 'unknown'
  if (input.sleepMinutes >= 420 && (input.hrv ?? 0) >= 60) return 'good'
  if (input.sleepMinutes >= 360) return 'okay'
  return 'poor'
}

function toContext(row: typeof healthDailyMetrics.$inferSelect): HealthDailyMetricContext {
  const sleepMinutes = row.sleepMinutes == null ? null : Number(row.sleepMinutes)
  const hrv = row.hrv == null ? null : Number(row.hrv)
  const restingHr = row.restingHr == null ? null : Number(row.restingHr)
  return {
    id: row.id,
    date: row.date,
    sleepMinutes,
    deepSleepMinutes: row.deepSleepMinutes == null ? null : Number(row.deepSleepMinutes),
    remSleepMinutes: row.remSleepMinutes == null ? null : Number(row.remSleepMinutes),
    hrv,
    restingHr,
    steps: row.steps == null ? null : Number(row.steps),
    envAudioDb: row.envAudioDb == null ? null : Number(row.envAudioDb),
    source: row.source,
    payload: row.payloadJson ? JSON.parse(row.payloadJson) : null,
    recoveryLabel: recoveryLabel({ sleepMinutes, hrv, restingHr }),
  }
}

/**
 * Idempotently upserts one day's recovery metrics keyed by (date, source).
 * A null field means "not reported this time" and keeps the stored value, so a later
 * partial upload (e.g. phone locked, some samples unreadable) never wipes the morning's data.
 * Returns the stored row so callers get the persisted id (which, on update,
 * is the original row's id — not a newly generated one).
 */
export async function upsertHealthDailyMetric(
  input: HealthDailyMetricInput,
): Promise<HealthDailyMetricContext> {
  const db = await getActivitiesDb()
  const id = generateId('health')
  const [row] = await db
    .insert(healthDailyMetrics)
    .values({
      id,
      date: input.date,
      sleepMinutes: input.sleepMinutes ?? null,
      deepSleepMinutes: input.deepSleepMinutes ?? null,
      remSleepMinutes: input.remSleepMinutes ?? null,
      hrv: input.hrv ?? null,
      restingHr: input.restingHr ?? null,
      steps: input.steps ?? null,
      envAudioDb: input.envAudioDb ?? null,
      source: input.source ?? 'healthkit',
      payloadJson: input.payload == null ? null : JSON.stringify(input.payload),
    })
    .onConflictDoUpdate({
      target: [healthDailyMetrics.date, healthDailyMetrics.source],
      set: {
        sleepMinutes: sql`coalesce(excluded.sleep_minutes, ${healthDailyMetrics.sleepMinutes})`,
        deepSleepMinutes: sql`coalesce(excluded.deep_sleep_minutes, ${healthDailyMetrics.deepSleepMinutes})`,
        remSleepMinutes: sql`coalesce(excluded.rem_sleep_minutes, ${healthDailyMetrics.remSleepMinutes})`,
        hrv: sql`coalesce(excluded.hrv, ${healthDailyMetrics.hrv})`,
        restingHr: sql`coalesce(excluded.resting_hr, ${healthDailyMetrics.restingHr})`,
        steps: sql`coalesce(excluded.steps, ${healthDailyMetrics.steps})`,
        envAudioDb: sql`coalesce(excluded.env_audio_db, ${healthDailyMetrics.envAudioDb})`,
        payloadJson: sql`coalesce(excluded.payload_json, ${healthDailyMetrics.payloadJson})`,
      },
    })
    .returning()
  return toContext(row)
}

export async function listHealthDailyMetrics(limit = 14) {
  const db = await getActivitiesDb()
  const rows = await db
    .select()
    .from(healthDailyMetrics)
    .orderBy(desc(healthDailyMetrics.date))
    .limit(limit)
  return rows.map(toContext)
}

export async function getLatestHealthDailyMetrics(limit = 7) {
  return listHealthDailyMetrics(limit)
}

/** 这条记录里有没有任何一项读数。上报端没拿到数据时也会落一行,全是空值。 */
export function hasHealthReading(metric: HealthDailyMetricContext): boolean {
  return [
    metric.sleepMinutes,
    metric.deepSleepMinutes,
    metric.remSleepMinutes,
    metric.hrv,
    metric.restingHr,
    metric.steps,
    metric.envAudioDb,
  ].some(value => value != null)
}

/**
 * 有没有能谈「恢复」的读数(睡眠 / HRV / 静息心率,都要戴表才有)。
 * Reason: 步数手机自己就能记。只有步数时若也算「有恢复数据」,复盘会写出「状态 unknown、睡眠未知」,
 * 编造恢复状态的检查也会失效。
 */
export function hasRecoveryReading(metric: HealthDailyMetricContext): boolean {
  return metric.sleepMinutes != null || metric.hrv != null || metric.restingHr != null
}

/** 同 getHealthWindow,但只要能谈恢复的记录;复盘和周总结用它。 */
export async function getRecoveryWindow(endDate: string, days: number): Promise<HealthDailyMetricContext[]> {
  return (await getHealthWindow(endDate, days)).filter(hasRecoveryReading)
}

/**
 * 截至某天(含)往前 N 天内、确有读数的记录,新的在前。
 * Reason: 「最近 N 条」在上报中断后会一直返回几个月前的数据,拿去当近况讲就是错的;
 * 要讲给用户听的地方都按日期窗口取。
 */
export async function getHealthWindow(endDate: string, days: number): Promise<HealthDailyMetricContext[]> {
  const db = await getActivitiesDb()
  const rows = await db
    .select()
    .from(healthDailyMetrics)
    .where(and(lte(healthDailyMetrics.date, endDate), gt(healthDailyMetrics.date, shiftDate(endDate, -days))))
    .orderBy(desc(healthDailyMetrics.date))
  return rows.map(toContext).filter(hasHealthReading)
}
