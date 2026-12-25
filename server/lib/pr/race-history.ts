/**
 * 判断一条运动记录「是不是比赛」的依据。
 *
 * Reason: 赛事名是同步时按日期和城市自动匹配出来的,小城市的比赛经常匹配不上,名字就一直空着。
 * 只认赛事名的话,用户明明跑过、也提前跟 PR 说过的比赛会被整场漏掉。所以查比赛时看三种依据:
 * 标了赛事名 → 计划里记着那天有比赛 → 没标名但距离够半马。后两种如实写明依据,由 PR 说清楚,
 * 这里不往库里补赛事名。
 */
import { and, eq, inArray } from 'drizzle-orm'

import { getActivitiesDb } from '@/lib/db/client'
import { memoryItems } from '@/lib/db/schema'

import { extractDates } from './passed-dates'
import { listRaceGoals } from './race-goals'
import { listRacePlans } from './race-plans'
import { shanghaiDate } from './shanghai-time'

/** 半马 21.0975 km;手表轨迹会有误差,放宽到 20 km。 */
export const HALF_MARATHON_MIN_METERS = 20_000
/** 计划有比赛的那天,短于这个距离的多半是热身或误触。 */
export const PLANNED_RACE_MIN_METERS = 3_000

const RACE_WORDS = /半马|全马|马拉松|越野赛|比赛|赛事|参赛/
const NOTE_MAX_LENGTH = 90
const NOTES_PER_DAY = 2

/** 日期(YYYY-MM-DD)→ 当时记下的计划原话。 */
export type PlannedRaceDays = Map<string, string[]>

function addNote(days: PlannedRaceDays, date: string, note: string) {
  // Reason: 这些日期会直接拼进查询的起止时刻,格式不对会让整次查询报错
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return
  const notes = days.get(date) ?? []
  const text = note.length > NOTE_MAX_LENGTH ? `${note.slice(0, NOTE_MAX_LENGTH)}…` : note
  if (notes.length < NOTES_PER_DAY && !notes.includes(text)) days.set(date, [...notes, text])
}

/** 用户说过要比赛的日子:比赛计划、正式目标、以及「目标」记忆里写明日期的比赛。 */
export async function listPlannedRaceDays(): Promise<PlannedRaceDays> {
  // Reason: 三个来源互不依赖,任何一个读失败都只是少一条线索,不该让整次查询失败。
  const [plans, goals, memories] = await Promise.all([
    listRacePlans().catch(() => []),
    listRaceGoals().catch(() => []),
    listGoalMemories().catch(() => []),
  ])
  const days: PlannedRaceDays = new Map()
  for (const plan of plans) if (plan.raceDate) addNote(days, plan.raceDate, [plan.name, plan.city].filter(Boolean).join('，'))
  // 目标存的是时刻(ISO),要换成上海的哪一天
  for (const goal of goals) addNote(days, shanghaiDate(new Date(goal.raceDate)), goal.name)
  for (const content of memories) {
    // 「从 9 月 1 日起减脂」这类目标也带日期,没提到比赛的不算
    if (RACE_WORDS.test(content)) for (const date of extractDates(content)) addNote(days, date, content)
  }
  return days
}

async function listGoalMemories(): Promise<string[]> {
  const db = await getActivitiesDb()
  // 久没提起的目标会转成 decayed,但它仍是「那天有比赛」的证据;用户亲手忘掉的(archived)不用
  const rows = await db
    .select({ content: memoryItems.content })
    .from(memoryItems)
    .where(and(eq(memoryItems.type, 'goal'), inArray(memoryItems.status, ['active', 'decayed'])))
  return rows.map(row => row.content)
}

interface RaceCandidate {
  date: string
  type: string
  distanceKm: number
  raceName: string | null
}

/** 同一天有好几条时只留比赛那条:有赛事名的优先,否则留最长的(其余是热身、放松)。 */
export function keepRaceOfDay<T extends RaceCandidate>(rows: T[]): T[] {
  return rows.filter(
    row =>
      row.raceName ||
      !rows.some(other => other !== row && other.date === row.date && (other.raceName || other.distanceKm > row.distanceKm)),
  )
}

/** 没标赛事名的记录为什么可能是比赛;有名字、或没有任何依据 → undefined。 */
export function raceBasis(
  row: RaceCandidate,
  planned: PlannedRaceDays,
  options: { includeLongRuns: boolean },
): string | undefined {
  if (row.raceName || row.type !== 'running') return undefined
  const meters = row.distanceKm * 1000
  const notes = planned.get(row.date)
  if (notes && meters >= PLANNED_RACE_MIN_METERS) return `没标赛事名，但计划里记着这天有比赛：「${notes.join('」「')}」`
  if (options.includeLongRuns && meters >= HALF_MARATHON_MIN_METERS) return '没标赛事名，也没记过计划；距离够半马，可能是比赛，也可能是长距离训练'
  return undefined
}
