/**
 * 查漏:报告里像指标的内容,有没有没读进来的。
 *
 * 各家版式不可能全认得。读不全可以,但得让他知道 —— 不然漏掉的那项超标了,PR 还会说「其他都正常」。
 */
import type { CheckupItem } from './checkup-parse'
import type { PdfLine } from './checkup-pdf'
import { parseRange } from './checkup-range'

const COMPARE = /^[<＜≤>＞≥]=?\d/
const NUMBER = /^\d+(?:\.\d+)?(?![\d.^:：/-])/
const keyOf = (line: PdfLine) => `${line.page}|${line.y}`
const plain = (text: string) => text.replace(/\s/g, '')

/** 一行里有几组「结果 + 参考范围」。 */
export function countMeasured(line: PdfLine): number {
  // 带逗号句号的是整句话(建议、描述),不是表格
  const cells = line.cells.filter(cell => !/[，。；、]/.test(cell.text))
  const text = cells.map(cell => cell.text).join(' ')
  if (!/[\u4e00-\u9fa5A-Za-z]{2}/.test(text)) return 0
  const words = text.replace(/(?<=\d)\s*([-‐‑‒–—―~～至])\s*(?=\d)/g, '$1').replace(/([<＜≤>＞≥]=?)\s+/g, '$1').split(' ')
  let [ranges, numbers, either] = [0, 0, 0]
  for (const word of words) {
    const bounds = parseRange(word)
    // 「<5.20」可能是参考范围,也可能是结果本身
    if (COMPARE.test(word)) either += 1
    else if (bounds && (bounds.low === null || bounds.high === null || bounds.low < bounds.high)) ranges += 1
    else if (NUMBER.test(word)) numbers += 1
  }
  return Math.min(ranges + either, numbers + either, Math.floor((ranges + numbers + either) / 2))
}

/**
 * 可能有项目没读到的页码。
 *
 * @param all   整份报告的行,用来找中间没有文字的页(多半是图片)。
 * @param lines 去掉页眉页脚后的行。
 * @param read  读成了指标的行。
 * @param prose 影像、查体这类文字描述的行,里面的数字不算指标。
 */
export function unreadPages(all: PdfLine[], lines: PdfLine[], read: Array<{ line: PdfLine; item: CheckupItem }>, prose: PdfLine[]): number[] {
  // 参考范围没读出来的不算读全:高低判断不了
  const complete = read.filter(({ item }) => parseRange(item.range))
  const perLine = new Map<string, number>()
  for (const { line } of complete) perLine.set(keyOf(line), (perLine.get(keyOf(line)) ?? 0) + 1)
  const skip = new Set(prose.map(keyOf))
  const pages = new Set<number>()
  for (const line of lines) {
    if (skip.has(keyOf(line))) continue
    const expected = countMeasured(line)
    if (expected <= (perLine.get(keyOf(line)) ?? 0)) continue
    // 开头的异常汇总会把后面的指标再列一遍,已经读到的不算漏
    const text = plain(line.cells.map(cell => cell.text).join(''))
    const repeated = complete.filter(({ item }) => text.includes(plain(item.name)) && text.includes(plain(item.value))).length
    if (expected > repeated) pages.add(line.page)
  }
  const withText = new Set(all.map(line => line.page))
  // 封面常常整页是图,不算
  for (let page = 2; page < Math.max(...withText); page += 1) if (!withText.has(page)) pages.add(page)
  return [...pages].sort((a, b) => a - b)
}
