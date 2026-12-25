/** 体检指标和参考范围的比较。高低由代码算,不靠模型判断。 */

export type CheckupFlag = 'high' | 'low' | 'abnormal'

const NUMBER = String.raw`-?\d+(?:\.\d+)?`

/** 「3.5—9.50」「<5.2」「≥90」→ 上下限;「阴性」这类文字返回 null。 */
export function parseRange(text: string | null): { low: number | null; high: number | null } | null {
  if (!text) return null
  const compact = text.replace(/\s/g, '').replace(/^[((\[]/, '')
  const between = compact.match(new RegExp(`^(${NUMBER})(?:-{1,2}|[‐‑‒–—―~～至])+(${NUMBER})`))
  if (between) return { low: Number(between[1]), high: Number(between[2]) }
  const upper = compact.match(new RegExp(`^(?:[<＜≤]=?|小于|不超过)(${NUMBER})`))
  if (upper) return { low: null, high: Number(upper[1]) }
  const lower = compact.match(new RegExp(`^(?:[>＞≥]=?|大于|不低于)(${NUMBER})`))
  if (lower) return { low: Number(lower[1]), high: null }
  return null
}

export function valueNumber(value: string): number | null {
  // Reason: 不能先去空格。两个数挨着时「6.1 5.9」会拼成 6.15
  const match = value.trim().match(new RegExp(`^[<>≤≥]?\\s*(${NUMBER})`))
  return match ? Number(match[1]) : null
}

/** 参考范围能算就按范围算;没有范围才看报告自己标的箭头。 */
export function judge(value: string, range: string | null, hint: string | null): CheckupFlag | null {
  const number = valueNumber(value)
  const bounds = parseRange(range)
  if (number !== null && bounds) {
    if (bounds.high !== null && number > bounds.high) return 'high'
    if (bounds.low !== null && number < bounds.low) return 'low'
    return null
  }
  const sign = (hint ?? '').trim()
  if (/[↑⬆]/.test(value) || /[↑⬆]|偏高|增高|升高|^H+$/.test(sign)) return 'high'
  if (/[↓⬇]/.test(value) || /[↓⬇]|偏低|降低|减低|^L+$/.test(sign)) return 'low'
  // 「弱阳性」「阳性(+)」「2+」都算;参考值本身就是阳性的(如疫苗抗体)不算
  if (/阳性|\d?\+/.test(value) && !/阳性|\+/.test(range ?? '')) return 'abnormal'
  return null
}

/** 超出参考范围百分之几;没有数字或没有界限为 null。 */
export function excessPercent(value: string, range: string | null, flag: CheckupFlag | null): number | null {
  const number = valueNumber(value)
  const bounds = parseRange(range)
  const limit = flag === 'high' ? bounds?.high : flag === 'low' ? bounds?.low : null
  return number === null || !limit ? null : Math.round((Math.abs(number - limit) / Math.abs(limit)) * 100)
}

/**
 * 超出多少,用大白话说。
 * Reason: 超出 60% 和超出 1% 都叫「偏高」,但轻重差很多,只给个箭头看不出来。
 */
export function describeExcess(value: string, range: string | null, flag: CheckupFlag | null): string | null {
  if (!flag) return null
  if (flag === 'abnormal') return '异常'
  const percent = excessPercent(value, range, flag)
  if (percent === null) return flag === 'high' ? '偏高' : '偏低'
  if (percent < 3) return flag === 'high' ? '刚过上限' : '刚低于下限'
  return flag === 'high' ? `高出上限 ${percent}%` : `低于下限 ${percent}%`
}
