/**
 * 体检报告 PDF → 带坐标的文字行。只在本机解析,原件不落盘、不发给模型。
 */
import { getDocumentProxy } from 'unpdf'

export interface PdfCell {
  x: number
  width: number
  text: string
}

export interface PdfLine {
  page: number
  /** 离页面底边的距离,越大越靠上。 */
  y: number
  /** 字号,判断两行是不是同一格里折的行要用。 */
  height: number
  cells: PdfCell[]
}

/** 能直接告诉用户的读取失败原因。 */
export class CheckupReadError extends Error {}

const MAX_PAGES = 80
/** 同一行里各列的基线可能差一两个点。 */
const SAME_LINE = 3

/**
 * 不少 PDF 的字体把常用字指到了「部首」区:显示是「长」,取出来是 U+2ED3。不换回来,
 * 「尿酸增高」「甲状腺」这类词就搜不到、也对不上。康熙部首区 NFKC 能换,补充区多数换不了,要查表。
 */
const RADICALS: Record<string, string> = {
  '\u2EA0': '民', '\u2EC1': '虎', '\u2EC4': '西', '\u2EC5': '见', '\u2EC6': '角', '\u2EC9': '贝', '\u2ECB': '车',
  '\u2ED1': '長', '\u2ED3': '长', '\u2ED4': '门', '\u2ED7': '雨', '\u2ED8': '青', '\u2ED9': '韦', '\u2EDA': '页',
  '\u2EDB': '风', '\u2EDC': '飞', '\u2EDD': '食', '\u2EE2': '马', '\u2EE3': '骨', '\u2EE4': '鬼', '\u2EE5': '鱼',
  '\u2EE6': '鸟', '\u2EE7': '卤', '\u2EE8': '麦', '\u2EE9': '黄', '\u2EEA': '黾', '\u2EEC': '齐', '\u2EEE': '齿',
  '\u2EF0': '龙',
}

/** 只动部首字符,不整段 NFKC。Reason: 整段转会把中文标点也变成半角。 */
export function normalizeText(text: string): string {
  return text.replace(/[\u2E80-\u2FDF]/g, char => RADICALS[char] ?? char.normalize('NFKC')).replace(/\s+/g, ' ').trim()
}

interface TextItem {
  str: string
  transform: number[]
  width: number
  height: number
}

function toLines(page: number, items: TextItem[]): PdfLine[] {
  const lines: PdfLine[] = []
  for (const item of items) {
    const text = normalizeText(item.str)
    if (!text) continue
    const [, , , , x, y] = item.transform
    const cell = { x, width: item.width, text }
    const line = lines.find(candidate => Math.abs(candidate.y - y) < SAME_LINE)
    if (line) {
      line.cells.push(cell)
      line.height = Math.max(line.height, item.height)
    } else {
      lines.push({ page, y, height: item.height, cells: [cell] })
    }
  }
  for (const line of lines) line.cells = mergeTouching(line.cells.sort((a, b) => a.x - b.x))
  return lines.sort((a, b) => b.y - a.y)
}

/** 有的 PDF 一个词拆成好几段,挨在一起的拼回去;隔开的留着当不同的列。 */
function mergeTouching(cells: PdfCell[]): PdfCell[] {
  const merged: PdfCell[] = []
  for (const cell of cells) {
    const last = merged.at(-1)
    if (last && cell.x - (last.x + last.width) < 1.5) {
      last.text += cell.text
      last.width = cell.x + cell.width - last.x
    } else {
      merged.push({ ...cell })
    }
  }
  return merged
}

/**
 * 去掉页眉页脚和水印:同样的字(数字不计)在三页以上的同一高度出现。
 * 姓名、体检号、机构、电话都印在这里,去掉之后不会进到结果里。
 *
 * @param keep 就算每页都在同一高度也要留的行(表头常常这样)。
 */
export function dropPageFurniture(lines: PdfLine[], keep: (line: PdfLine) => boolean): PdfLine[] {
  const keyOf = (line: PdfLine) => `${Math.round(line.y / 2)}|${line.cells.map(cell => cell.text.replace(/\d+/g, '#')).join('|')}`
  const pages = new Map<string, Set<number>>()
  for (const line of lines) {
    const key = keyOf(line)
    pages.set(key, (pages.get(key) ?? new Set()).add(line.page))
  }
  return lines.filter(line => pages.get(keyOf(line))!.size < 3 || keep(line))
}

export async function readPdfLines(bytes: Uint8Array): Promise<PdfLine[]> {
  let pdf: Awaited<ReturnType<typeof getDocumentProxy>>
  try {
    pdf = await getDocumentProxy(bytes)
  } catch (error) {
    const name = (error as Error).name
    throw new CheckupReadError(name === 'PasswordException' ? '这份 PDF 有密码,去掉密码再传' : '这个文件打不开,确认是 PDF 原件')
  }
  try {
    if (pdf.numPages > MAX_PAGES) throw new CheckupReadError(`页数太多(${pdf.numPages} 页),只支持 ${MAX_PAGES} 页以内`)
    const lines: PdfLine[] = []
    for (let number = 1; number <= pdf.numPages; number += 1) {
      const page = await pdf.getPage(number)
      const content = await page.getTextContent()
      lines.push(...toLines(number, content.items.filter((item): item is typeof item & TextItem => 'str' in item)))
      page.cleanup()
    }
    if (!lines.length) throw new CheckupReadError('这份是扫描件,里面没有文字。可以把有异常的那几页拍照发给我')
    return lines
  } finally {
    await pdf.loadingTask.destroy()
  }
}
