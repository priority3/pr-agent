/**
 * 联网搜索(百度千帆「百度搜索」接口)。
 *
 * Reason: 模型走的中转会默默丢掉各家自带的搜索工具,原来的 Bing RSS 又搜不到国内的小比赛 ——
 * 他在浏览器里一搜就有的日期,PR 查了六轮都没有。密钥在管理后台填,没填时这个工具对模型不可见。
 * 文档:https://cloud.baidu.com/doc/qianfan-api/s/Wmbq4z7e5
 */
import { getRuntimeSetting } from '@/lib/config'

const ENDPOINT = 'https://qianfan.baidubce.com/v2/ai_search/web_search'
const TIMEOUT_MS = 12_000
/** 接口的查询上限:72 个字符,汉字算 2 个,超出会被直接截断。 */
const MAX_QUERY_WEIGHT = 72

export type SearchRecency = 'week' | 'month' | 'semiyear' | 'year'

export interface WebSearchHit {
  url: string
  title: string
  site: string
  /** 网页发布日期(YYYY-MM-DD),没有就是 null。 */
  date: string | null
  /** 网页原文片段,最多 2000 字。 */
  text: string
}

async function apiKey(): Promise<string> {
  return (await getRuntimeSetting('BAIDU_SEARCH_API_KEY')).trim()
}

export async function isWebSearchConfigured(): Promise<boolean> {
  return Boolean(await apiKey())
}

/** 按接口的算法截到上限,在词之间断开,免得最后一个词只剩半截。 */
export function fitQuery(query: string): string {
  const text = query.replace(/\s+/g, ' ').trim()
  let weight = 0
  let end = 0
  for (const char of text) {
    weight += /[\u0000-\u00ff]/.test(char) ? 1 : 2
    if (weight > MAX_QUERY_WEIGHT) {
      const lastSpace = text.lastIndexOf(' ', end)
      return text.slice(0, lastSpace > 0 ? lastSpace : end)
    }
    end += char.length
  }
  return text
}

/** 接口的错误码 → 能直接讲给他听的原因。 */
function explainError(status: number, code: string, message: string): string {
  if (/QUOTA_USER_DAILY_FREE/i.test(code)) return '今天的免费搜索次数用完了,明天恢复'
  if (/RATE_LIMIT/i.test(code)) return '搜索太频繁了,稍等一会儿再试'
  if (/BILLING/i.test(code)) return '搜索账户欠费了'
  if (status === 401 || status === 403 || code === '216003') return '搜索密钥无效或没有开通权限'
  return `搜索服务出错(${code || `HTTP ${status}`}${message ? `:${message.slice(0, 80)}` : ''})`
}

interface BaiduReference { title?: string; url?: string; website?: string; web_anchor?: string; content?: string; snippet?: string; date?: string; type?: string }

export async function searchWeb(query: string, options: { limit?: number; recency?: SearchRecency } = {}): Promise<WebSearchHit[]> {
  const key = await apiKey()
  if (!key) throw new Error('还没有配置搜索密钥')
  const response = await fetch(ENDPOINT, {
    method: 'POST',
    signal: AbortSignal.timeout(TIMEOUT_MS),
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
    body: JSON.stringify({
      messages: [{ role: 'user', content: fitQuery(query) }],
      search_source: 'baidu_search_v2',
      resource_type_filter: [{ type: 'web', top_k: options.limit ?? 8 }],
      ...(options.recency ? { search_recency_filter: options.recency } : {}),
    }),
  })
  const body = await response.json().catch(() => null) as { references?: BaiduReference[]; code?: string | number; message?: string } | null
  // Reason: 参数错误和内部错误也是 HTTP 200,只看状态码会把「出错」当成「没搜到」。
  if (!response.ok || !body || body.code) throw new Error(explainError(response.status, String(body?.code ?? ''), body?.message ?? ''))
  return (body.references ?? []).flatMap(item => typeof item.url === 'string' && /^https?:\/\//.test(item.url) && (item.type ?? 'web') === 'web' ? [{
    url: item.url,
    title: (item.title ?? '').trim(),
    site: (item.website || item.web_anchor || new URL(item.url).hostname).trim(),
    date: item.date?.match(/\d{4}-\d{2}-\d{2}/)?.[0] ?? null,
    text: (item.content || item.snippet || '').replace(/\s+/g, ' ').trim(),
  }] : [])
}
