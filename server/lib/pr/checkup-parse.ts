/**
 * 体检报告的文字行 → 指标、检查所见、结论。
 *
 * 按表头的列位置取数,不交给模型认。Reason: 数字认错一位意思就变了;而且这样报告原文
 * 不用离开服务器。认的是「检查项目 / 测量结果 / 参考区间」这种通用表头,不绑定某一家机构。
 */
import { countMeasured, unreadPages } from './checkup-coverage'
import { CheckupReadError, dropPageFurniture, type PdfCell, type PdfLine } from './checkup-pdf'
import { judge, parseRange, type CheckupFlag } from './checkup-range'

export interface CheckupItem {
  section: string
  name: string
  abbr: string | null
  value: string
  unit: string | null
  range: string | null
  flag: CheckupFlag | null
}

export interface CheckupNote {
  section: string
  name: string
  text: string
}

export interface ParsedCheckup {
  /** 体检日期 YYYY-MM-DD;报告里没找到为 null。 */
  date: string | null
  items: CheckupItem[]
  /** 影像、查体这类文字结果。 */
  findings: CheckupNote[]
  /** 医生列出的异常;正常的不列。 */
  conclusions: string[]
  /** 可能有项目没读到的 PDF 页码;读全了是空的。 */
  unreadPages: number[]
}

/** other = 表头里有、但用不上的列(序号、上次结果)。单列出来,免得下面的字并进旁边那列。 */
type ColumnKey = 'name' | 'abbr' | 'value' | 'finding' | 'hint' | 'range' | 'unit' | 'other'
type Columns = Array<{ key: ColumnKey; cell: PdfCell }>
type Row = Partial<Record<ColumnKey, string>>

/** 顺序有讲究:「检查所见」要先于「结果」判断,「异常描述」要先于其他。 */
const HEADERS: Array<[ColumnKey, RegExp]> = [
  ['name', /^(检查|检验|检测|化验|测定|体检)?((项目|指标)(名称)?|名称)$/],
  ['abbr', /^(缩写|简称|代号|英文(名称|缩写)?)$/],
  ['finding', /所见|描述$|^(检查|体检)结果描述$/],
  ['hint', /^(提示|标志|标识|状态|异常(描述|提示|标识)?|高低)$/],
  ['range', /参考|正常(值|范围)/],
  ['unit', /^单位$/],
  ['value', /^(本次|检查|检验|检测|测量|测定|化验|测试)?(结果值?|数值)$|^(本次|检查|检验|检测|测量|测定|化验|测试)值$/],
]
const CONCLUSION = /^(初步意见|小结|结论|检查(结论|提示|意见)|诊断意见|超声提示|影像诊断|意见)[：:]?$/
const STAFF = /\s*(检查者|操作者|审核者|报告者|(检查|检验|审核|报告|初审|终审|主检)(医生|医师|者)|录入者)\s*[：:].*$/
const NOISE = /^[*＊]|^注\s*[：:]|^温馨提示/
const NORMAL = /^(未见(明显)?异常|(大致)?正常|无(特殊|异常)?|阴性|放弃(检查)?|未检|弃检|[-—/])[。.]?$/
const LIST_TITLE = /(阳性(结果|体征)|异常(情况|结果|指标)).{0,8}$|^(体检|总检)(结论|综述)[：:]?$/

const plain = (text: string) => text.replace(/\s/g, '')

function columnKey(text: string): ColumnKey {
  // 「异常描述」是提示列,别被「描述$」抢成检查所见
  return /^异常/.test(text) ? 'hint' : HEADERS.find(([, pattern]) => pattern.test(text))?.[0] ?? 'other'
}

const has = (columns: Columns, key: ColumnKey) => columns.some(column => column.key === key)
const usable = (columns: Columns) => has(columns, 'value') || has(columns, 'finding')

/**
 * 这一行是不是表头;是就按栏分组返回。
 * 化验单常左右两栏并排,一行里有两套「项目 / 结果 / 参考值」,每遇到一个「项目」算新的一栏。
 */
export function headerGroups(line: PdfLine): Columns[] | null {
  const cells: Columns = line.cells
    .filter(cell => !STAFF.test(` ${cell.text}`))
    .map(cell => ({ key: columnKey(plain(cell.text)), cell }))
  const names = cells.flatMap((column, index) => (column.key === 'name' ? [index] : []))
  // 项目名前面可能还有「序号」「代号」,右边那栏也从它开始算
  const starts = names.map((at, index) => (index ? Math.max(at - names[0], names[index - 1] + 1) : 0))
  const groups = starts.map((start, index) => cells.slice(start, starts[index + 1]).map((column, position, group): Columns[number] =>
    group.findIndex(({ key }) => key === column.key) < position ? { ...column, key: 'other' } : column))
  return groups.some(usable) ? groups : null
}

/** 表格内容有的跟表头左对齐,有的居中,两种都比一下,取更近的那列。 */
function gapTo(cell: PdfCell, header: PdfCell): number {
  return Math.min(Math.abs(cell.x - header.x), Math.abs(cell.x + cell.width / 2 - (header.x + header.width / 2)))
}

function columnOf(cell: PdfCell, columns: Columns): ColumnKey {
  return columns.reduce((best, column) => (gapTo(cell, column.cell) < gapTo(cell, best.cell) ? column : best)).key
}

/** 并排的几栏拆开,每栏当成单独的一张表来读。 */
function linesOf(group: Columns, groups: Columns[], lines: PdfLine[]): PdfLine[] {
  if (groups.length === 1) return lines
  const nearest = (cell: PdfCell) => groups
    .map(columns => ({ columns, gap: Math.min(...columns.map(column => gapTo(cell, column.cell))) }))
    .reduce((best, next) => (next.gap < best.gap ? next : best)).columns
  return lines.map(line => ({ ...line, cells: line.cells.filter(cell => nearest(cell) === group) })).filter(line => line.cells.length)
}

function toRow(line: PdfLine, columns: Columns): Row {
  const row: Row = {}
  for (const cell of line.cells) {
    const key = columnOf(cell, columns)
    row[key] = row[key] ? `${row[key]} ${cell.text}` : cell.text
  }
  return row
}

/** 折成两行的项目名(「幽门螺杆菌检测(C14呼气」+「试验)」)归给离得最近的那一行数据。 */
function valueItems(lines: PdfLine[], columns: Columns, section: string): Array<{ line: PdfLine; item: CheckupItem }> {
  const rows = lines.map(line => ({ line, row: toRow(line, columns) }))
  const anchors = rows.filter(({ row }) => row.value)
  const names = new Map(anchors.map(anchor => [anchor, anchor.row.name ? [{ y: anchor.line.y, text: anchor.row.name }] : []]))
  for (const fragment of rows) {
    // 整行都是数据的是旁边另一张表,不是折下来的名字
    if (fragment.row.value || !fragment.row.name || countMeasured(fragment.line)) continue
    const near = anchors
      .filter(anchor => anchor.line.page === fragment.line.page)
      .map(anchor => ({ anchor, gap: Math.abs(anchor.line.y - fragment.line.y) }))
      .filter(({ gap }) => gap < fragment.line.height * 1.7)
      // 自己没有名字的优先,其次才比远近
      .sort((a, b) => Number(Boolean(a.anchor.row.name)) - Number(Boolean(b.anchor.row.name)) || a.gap - b.gap)[0]
    if (near) names.get(near.anchor)!.push({ y: fragment.line.y, text: fragment.row.name })
  }
  return anchors.flatMap(anchor => {
    const label = names.get(anchor)!.sort((a, b) => b.y - a.y).map(part => part.text).join('')
    if (!label) return []
    const { row } = anchor
    // 「总胆固醇(TC)」把缩写写在名字里的拆开,才能和别家报告的同一项对上
    const [, name, inlineAbbr] = label.match(/^(.+?)\s*[（(]([A-Za-z][\w\-/%]*)[)）]$/) ?? [null, label, null]
    // 没有「提示」列的报告,箭头常跟在数字后面
    const value = row.value!.replace(/\s*[↑↓⬆⬇]+\s*$/, '')
    const range = row.range ?? null
    return [{
      line: anchor.line,
      item: {
        section, name: name!, abbr: row.abbr ?? inlineAbbr ?? null, value, unit: row.unit ?? null, range,
        flag: judge(row.value!, range, row.hint ?? null),
      },
    }]
  })
}

/** 一格文字常折成好几行,项目名又在格子中间:先按行距分成一格一格,再认名字。 */
function findingNotes(lines: PdfLine[], columns: Columns, section: string): CheckupNote[] {
  const gaps = lines.slice(1).map((line, index) => lines[index].page === line.page ? lines[index].y - line.y : Infinity)
  const tight = Math.min(...gaps, Infinity)
  const blocks: Array<{ name: string; text: string }> = []
  lines.forEach((line, index) => {
    const row = toRow(line, columns)
    const last = blocks.at(-1)
    const starts = !last || gaps[index - 1] > tight * 1.25 || Boolean(row.name && last.name)
    const block = starts ? { name: '', text: '' } : last
    if (starts) blocks.push(block)
    if (row.name) block.name = row.name
    block.text += row.finding ?? row.value ?? ''
  })
  return blocks.filter(block => block.name && block.text).map(block => ({ section, ...block }))
}

const listEntry = (text: string) => text.match(/^[【[（(]?\s*(\d{1,2})\s*[】\])）、.．]\s*(.+)$/)
const splitConclusion = (text: string) => text.split(/[；;]|(?<!\d)\d{1,2}[.、．](?!\d)/).map(part => part.trim()).filter(Boolean)

function readDate(lines: PdfLine[]): string | null {
  const found: Array<{ rank: number; date: string }> = []
  for (const line of lines) {
    const text = plain(line.cells.map(cell => cell.text).join(' '))
    for (const match of text.matchAll(/(体检|检查|登记|总检|报告|打印)?(日期|时间)?[：:]?(20\d{2})[.\-/年](\d{1,2})[.\-/月](\d{1,2})/g)) {
      const [, kind, label, year, month, day] = match
      if (Number(month) > 12 || Number(day) > 31) continue
      const rank = label && /体检|检查/.test(kind ?? '') ? 0 : label ? 1 : 2
      found.push({ rank, date: `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}` })
    }
  }
  return found.sort((a, b) => a.rank - b.rank)[0]?.date ?? null
}

/** 报告开头「阳性结果和异常情况」下面那份编号清单。 */
function readConclusionList(lines: PdfLine[]): string[] {
  for (let index = 0; index < lines.length; index += 1) {
    if (!LIST_TITLE.test(plain(lines[index].cells.map(cell => cell.text).join('')))) continue
    const entries: string[] = []
    for (const line of lines.slice(index + 1)) {
      const entry = listEntry(line.cells.map(cell => cell.text).join(''))
      // 编号要接得上:后面的章节标题也是「2. 专家建议」这种写法
      if (Number(entry?.[1]) !== entries.length + 1) break
      entries.push(entry![2].trim())
    }
    if (entries.length) return entries.flatMap(splitConclusion).filter(entry => entry.length <= 60)
  }
  return []
}

export function parseCheckup(allLines: PdfLine[]): ParsedCheckup {
  const date = readDate(allLines)
  const lines = dropPageFurniture(allLines, line => headerGroups(line) !== null)
  const read: Array<{ line: PdfLine; item: CheckupItem }> = []
  const findingLines: PdfLine[] = []
  const findings: CheckupNote[] = []
  const sectionConclusions: string[] = []

  let section = ''
  /** 表头前最近的一行短文字就是科室名;带「检查者」的那行最可靠,不让后面的杂字盖掉。 */
  let title: { text: string; sure: boolean } | null = null
  let groups: Columns[] | null = null
  let table: PdfLine[] = []
  let conclusionX: number | null = null

  const flush = () => {
    for (const columns of groups?.filter(usable) ?? []) {
      const mine = linesOf(columns, groups!, table)
      if (has(columns, 'value')) {
        read.push(...valueItems(mine, columns, section))
      } else if (mine.length) {
        findings.push(...findingNotes(mine, columns, section))
        findingLines.push(...mine)
      }
    }
    table = []
  }

  for (const line of lines) {
    const first = line.cells[0].text
    if (NOISE.test(first)) continue
    const header = headerGroups(line)
    if (header) {
      flush()
      if (title) section = title.text
      ;[groups, title, conclusionX] = [header, null, null]
      continue
    }
    if (CONCLUSION.test(plain(first))) {
      flush()
      groups = null
      conclusionX = line.cells[1]?.x ?? first.length
      sectionConclusions.push(...splitConclusion(line.cells.slice(1).map(cell => cell.text).join('')))
      continue
    }
    const signed = line.cells.some(cell => STAFF.test(` ${cell.text}`))
    const texts = line.cells.map(cell => ` ${cell.text}`.replace(STAFF, '').trim()).filter(Boolean)
    if (signed) {
      flush()
      ;[groups, conclusionX] = [null, null]
      if (texts.length === 1 && texts[0].length <= 20) title = { text: texts[0], sure: true }
      continue
    }
    if (conclusionX !== null && line.cells.length === 1 && Math.abs(line.cells[0].x - conclusionX) < 4) {
      sectionConclusions.push(...splitConclusion(first))
      continue
    }
    if (groups) table.push(line)
    if (texts.length === 1 && texts[0].length <= 20 && !title?.sure) title = { text: texts[0], sure: false }
  }
  flush()

  const listed = readConclusionList(lines)
  const conclusions = [...new Set((listed.length ? listed : sectionConclusions).filter(text => !NORMAL.test(plain(text))))]
  const items = read.map(({ item }) => item)
  const measured = items.filter(item => parseRange(item.range) || item.flag)
  if (measured.length < 3) throw new CheckupReadError('没认出体检指标。这份的版式我还读不了,可以把有异常的那几页拍照发给我')
  return { date, items, findings, conclusions, unreadPages: unreadPages(allLines, lines, read, findingLines) }
}
