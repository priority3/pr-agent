/**
 * 给「目标」类记忆标注哪些日期已经过去,以及那天实际跑了什么。
 *
 * Reason: 记忆是长期存的,「计划 10 月 18 日参加半马」在比赛跑完后仍是 active,模型会照着
 * 继续倒计时(2026-12-21 的反思还在说「距离遂宁那场半马还有六周」)。在**读取时**用代码
 * 判断,不改库里原文、不依赖定时任务,也不靠提示词让模型自己算日期。
 */
import { and, desc, gte, lt } from 'drizzle-orm'

import { getActivitiesDb } from '@/lib/db/client'
import { activities } from '@/lib/db/schema'

import type { MemoryContext } from './memory'
import { shanghaiDate, shanghaiDayRange } from './shanghai-time'

const TYPE_LABEL: Record<string, string> = { running: '跑步', cycling: '骑行', walking: '步行' }
/** 一条记忆最多回查几天的活动,防止长列表拖慢上下文装配。 */
const MAX_LOOKUPS = 4

// 完整日期 | M月D日 | D日/号;后两种沿用前一个日期的年/月(「2026-10-18 和 25 号」)。
const DATE_TOKEN =
  /(\d{4})\s*[-/.年]\s*(\d{1,2})\s*[-/.月]\s*(\d{1,2})(?!\d)\s*[日号]?|(?<!\d)(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]?|(?<!\d)(\d{1,2})\s*[日号]/g

function toDate(year: number, month: number, day: number): string | null {
  const value = new Date(Date.UTC(year, month - 1, day))
  // 2 月 31 日这类会被 Date 顺延,月份对不上即无效
  return value.getUTCMonth() === month - 1 && value.getUTCDate() === day ? value.toISOString().slice(0, 10) : null
}

/**
 * 取出文本里的所有日期。没有完整日期,或含有说不准的写法时返回空数组 ——
 * 宁可不标注,也不能把还没到的比赛说成已经结束。
 */
export function extractDates(text: string): string[] {
  const dates: string[] = []
  let previous: string | null = null
  for (const match of text.matchAll(DATE_TOKEN)) {
    let date: string | null
    if (match[1]) {
      date = toDate(Number(match[1]), Number(match[2]), Number(match[3]))
    } else {
      if (!previous) return []
      const year = Number(previous.slice(0, 4))
      const month = match[4] ? Number(match[4]) : Number(previous.slice(5, 7))
      const day = Number(match[4] ? match[5] : match[6])
      date = toDate(year, month, day)
      // 「12 月 20 日和 1 月 3 日」:后写的更早,说明跨年了
      if (date && match[4] && date < previous) date = toDate(year + 1, month, day)
    }
    if (!date) return []
    dates.push(date)
    previous = date
  }
  // 剩余文本里还有「10-25」这种无法和配速/区间区分的写法 → 整条不判断
  if (/(?<![\d:])\d{1,2}[-/]\d{1,2}(?![\d:])/.test(text.replace(DATE_TOKEN, ' '))) return []
  return Array.from(new Set(dates)).sort()
}

async function describeDay(date: string): Promise<string> {
  const db = await getActivitiesDb()
  const { start, end } = shanghaiDayRange(date)
  const [row] = await db
    .select({ type: activities.type, distance: activities.distance, raceName: activities.raceName })
    .from(activities)
    .where(and(gte(activities.startTime, start), lt(activities.startTime, end)))
    .orderBy(desc(activities.distance))
    .limit(1)
  if (!row) return `${date} 当天无运动记录`
  const race = row.raceName?.trim() ? `「${row.raceName.trim()}」` : ''
  return `${date} 当天${TYPE_LABEL[row.type] ?? row.type} ${(row.distance / 1000).toFixed(1)} km${race}`
}

/** 文本里的日期有已过去的 → 追加一段事实标注;没有则原样返回。 */
export async function annotatePassedDates(text: string, today = shanghaiDate()): Promise<string> {
  const dates = extractDates(text)
  const passed = dates.filter(date => date < today)
  if (!passed.length) return text
  const upcoming = dates.filter(date => date >= today)
  const facts = await Promise.all(passed.slice(-MAX_LOOKUPS).map(describeDay))
  return upcoming.length
    ? `${text}（其中已过去：${facts.join('；')}。还没到：${upcoming.join('、')}）`
    : `${text}（日期已过去：${facts.join('；')}）`
}

/** 只处理 goal:习惯/伤病里的日期是「从哪天起」的背景,不存在过期。 */
export async function annotateGoalMemories(memories: MemoryContext[]): Promise<MemoryContext[]> {
  return Promise.all(
    memories.map(async memory =>
      memory.type === 'goal' ? { ...memory, content: await annotatePassedDates(memory.content) } : memory,
    ),
  )
}
