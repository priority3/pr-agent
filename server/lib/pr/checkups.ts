/** 体检报告的存取,以及给页面和 PR 看的整理。 */
import { createHash } from 'node:crypto'
import { desc, eq } from 'drizzle-orm'

import { getActivitiesDb } from '@/lib/db/client'
import { healthCheckups } from '@/lib/db/schema'

import { parseCheckup, type CheckupItem, type ParsedCheckup } from './checkup-parse'
import { readPdfLines } from './checkup-pdf'
import { describeExcess, excessPercent } from './checkup-range'

export interface Checkup extends ParsedCheckup {
  id: string
}

/** 超出这么多就不能轻描淡写,回复里必须讲到并劝他去看医生。 */
const SERIOUS_PERCENT = 20

function fromRow(row: typeof healthCheckups.$inferSelect): Checkup {
  // 早先存的没有 unreadPages
  return { unreadPages: [], ...(JSON.parse(row.contentJson) as Omit<ParsedCheckup, 'unreadPages'>), id: row.id }
}

/** 按体检日期从新到旧;没读到日期的按上传时间排。 */
export async function listCheckups(): Promise<Checkup[]> {
  const db = await getActivitiesDb()
  const rows = await db.select().from(healthCheckups).orderBy(desc(healthCheckups.createdAt))
  const dayOf = (row: typeof healthCheckups.$inferSelect) => row.date ?? row.createdAt.toISOString().slice(0, 10)
  return rows.sort((a, b) => dayOf(b).localeCompare(dayOf(a))).map(fromRow)
}

export async function getCheckup(id: string): Promise<Checkup | null> {
  const db = await getActivitiesDb()
  const [row] = await db.select().from(healthCheckups).where(eq(healthCheckups.id, id)).limit(1)
  return row ? fromRow(row) : null
}

export async function deleteCheckup(id: string): Promise<boolean> {
  const db = await getActivitiesDb()
  return (await db.delete(healthCheckups).where(eq(healthCheckups.id, id)).returning({ id: healthCheckups.id })).length > 0
}

/** 读 PDF、存指标。同一份再传一次还是同一条,不会重复。原件读完就丢。 */
export async function importCheckup(bytes: Uint8Array): Promise<Checkup> {
  const parsed = parseCheckup(await readPdfLines(bytes))
  const identity = JSON.stringify([parsed.date, parsed.items.map(item => [item.section, item.name, item.value])])
  const id = `checkup_${createHash('sha256').update(identity).digest('hex').slice(0, 24)}`
  const contentJson = JSON.stringify(parsed)
  const db = await getActivitiesDb()
  await db.insert(healthCheckups).values({ id, date: parsed.date, contentJson })
    .onConflictDoUpdate({ target: healthCheckups.id, set: { contentJson } })
  return { ...parsed, id }
}

/** 超出范围的项,超得多的在前。 */
export function outOfRange(checkup: Checkup): CheckupItem[] {
  const weight = (item: CheckupItem) => excessPercent(item.value, item.range, item.flag) ?? 0
  return checkup.items.filter(item => item.flag).sort((a, b) => weight(b) - weight(a))
}

const isSerious = (item: CheckupItem) => (excessPercent(item.value, item.range, item.flag) ?? 0) >= SERIOUS_PERCENT

export const seriousItems = (checkup: Checkup) => outOfRange(checkup).filter(isSerious).map(item => item.name)

/** 「PDF 第 2、5 页」;读全了为 null。 */
export function unreadText({ unreadPages: pages }: Checkup): string | null {
  if (!pages.length) return null
  return `PDF 第 ${pages.slice(0, 6).join('、')} ${pages.length > 6 ? `等 ${pages.length} ` : ''}页`
}

export const countEntries = (checkup: Checkup) => checkup.items.length + checkup.findings.length

/** 两份报告里是不是同一项:缩写一样,或名字一样。 */
export function sameItem(a: CheckupItem, b: CheckupItem): boolean {
  return a.name === b.name || Boolean(a.abbr && b.abbr && a.abbr.toUpperCase() === b.abbr.toUpperCase())
}

/** 「总胆固醇 7.80 mmol/L，参考 0.00—5.20，高出上限 50%」 */
export function itemLine(item: CheckupItem): string {
  const note = describeExcess(item.value, item.range, item.flag)
  return [
    `${item.name} ${item.value}${item.unit ? ` ${item.unit}` : ''}`,
    item.range ? `参考 ${item.range}` : null,
    note,
  ].filter(Boolean).join('，')
}

interface CheckupViewItem extends Pick<CheckupItem, 'name' | 'value' | 'unit' | 'range' | 'flag'> {
  note: string | null
  /** 超得多,页面用醒目的颜色 */
  serious: boolean
}

export interface CheckupView {
  id: string
  date: string | null
  total: number
  /** 可能有项目没读到的地方,如「PDF 第 2 页」;读全了为 null */
  unread: string | null
  outOfRange: CheckupViewItem[]
  conclusions: string[]
  sections: Array<{ name: string; items: CheckupViewItem[]; findings: Array<{ name: string; text: string }> }>
}

export function toCheckupView(checkup: Checkup): CheckupView {
  const view = (item: CheckupItem): CheckupViewItem => {
    const { name, value, unit, range, flag } = item
    return { name, value, unit, range, flag, note: describeExcess(value, range, flag), serious: isSerious(item) }
  }
  const names = [...new Set([...checkup.items, ...checkup.findings].map(entry => entry.section))]
  return {
    id: checkup.id,
    date: checkup.date,
    total: countEntries(checkup),
    unread: unreadText(checkup),
    outOfRange: outOfRange(checkup).map(view),
    conclusions: checkup.conclusions,
    sections: names.map(name => ({
      name: name || '其他',
      items: checkup.items.filter(item => item.section === name).map(view),
      findings: checkup.findings.filter(note => note.section === name).map(note => ({ name: note.name, text: note.text })),
    })),
  }
}
