/**
 * 同步链路体检(probe 干跑) —— **不进 123 条行为判据,也不写任何库**。
 *
 * 为什么单独存在:评测的 pr-agent 被 isolate 到 `data/eval.db`,而同步的真实执行体
 * (runPaceFlow-admin) 写的是它自己的库。两库不同源,所以「对话里同步完再查」在评测里
 * 必然对不上 —— 硬塞进去只会产生假红。这里退一步,只回答一个问题:
 * **同步能力现在到底通不通、拉到的数据形状对不对**。答案直接看返回结果,不经过模型。
 *
 * 走 `/api/sync/keep` 的 probe 分支(admin 侧实现):
 * 真登录 Keep → 真拉最近 N 条 → 映射成字段返回,**不写库、不触发复盘**。
 * 所以它对生产库是零副作用的,可以放心对着线上 admin 跑。
 *
 * 用法(本机没有 admin 时先开隧道,线上 3030 只监听 127.0.0.1):
 *   ssh -N -L 3030:127.0.0.1:3030 tencent-cvm
 *   SYNC_WEBHOOK_URL=http://127.0.0.1:3030/api/sync/keep \
 *   SYNC_WEBHOOK_TOKEN=<与线上 pr-agent 同名变量一致> \
 *   bun run scripts/eval/sync-probe.ts --limit=3
 *
 * 退出码:0 = 全部通过;1 = 有断言失败;2 = 缺配置。
 */
const DEFAULT_LIMIT = 3
/** Keep 登录 + 拉详情实测约 16s,给足余量(慢的时候会分页拉轨迹)。 */
const TIMEOUT_MS = 90_000
/** 派生配速的合理区间(秒/公里):快于 3'00" 或慢于 15'00" 基本就是单位/时间戳错。 */
const PACE_MIN_SEC = 180
const PACE_MAX_SEC = 900

interface ProbeActivity {
  id?: string
  title?: string
  startTime?: string
  durationSec?: number
  distanceM?: number
  avgHr?: number | null
  maxHr?: number | null
  hasGpx?: boolean
  gpxPoints?: number
}

interface ProbeResponse {
  probe?: boolean
  count?: number
  activities?: ProbeActivity[]
  error?: string
}

interface Check {
  name: string
  ok: boolean
  detail: string
}

function paceText(distanceM: number, durationSec: number): string | null {
  if (!(distanceM > 0) || !(durationSec > 0)) return null
  const secPerKm = Math.round(durationSec / (distanceM / 1000))
  const m = Math.floor(secPerKm / 60)
  const s = String(secPerKm % 60).padStart(2, '0')
  return `${m}'${s}"`
}

function fmtDate(iso?: string): string {
  if (!iso) return '-'
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  // 展示成本地时间,便于和「今天/昨天」对账(Keep 返回的是 UTC ISO)。
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(d)
}

async function main(): Promise<number> {
  const url = (process.env.SYNC_WEBHOOK_URL ?? '').trim()
  const token = (process.env.SYNC_WEBHOOK_TOKEN ?? '').trim()
  const limitArg = process.argv.find(arg => arg.startsWith('--limit='))
  const limit = limitArg ? Math.max(1, Number(limitArg.slice('--limit='.length)) || DEFAULT_LIMIT) : DEFAULT_LIMIT

  if (!url) {
    console.error('[sync-probe] 缺 SYNC_WEBHOOK_URL。')
    console.error('  本机没有 admin 时先开隧道:ssh -N -L 3030:127.0.0.1:3030 tencent-cvm')
    console.error('  再:SYNC_WEBHOOK_URL=http://127.0.0.1:3030/api/sync/keep SYNC_WEBHOOK_TOKEN=… bun run scripts/eval/sync-probe.ts')
    return 2
  }

  // 打印目标时剥掉 query,避免把 token 之类的串带进日志。
  console.log(`[sync-probe] ${url.replace(/\?.*$/, '')}｜limit=${limit}｜鉴权=${token ? 'Bearer' : '无(admin 只认会话时会 401)'}`)

  const startedAt = Date.now()
  let status = 0
  let raw = ''
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({ probe: true, limit }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    status = res.status
    raw = await res.text()
  } catch (error) {
    const e = error as Error
    const hint = e.name === 'TimeoutError' || e.name === 'AbortError'
      ? `请求超过 ${TIMEOUT_MS / 1000}s 未返回(Keep 登录/拉详情异常慢)`
      : `连不上同步入口:${e.message}(隧道没开?admin 没起?)`
    console.error(`[sync-probe] ❌ ${hint}`)
    return 1
  }

  const elapsed = Date.now() - startedAt
  let body: ProbeResponse = {}
  try {
    body = JSON.parse(raw) as ProbeResponse
  } catch {
    // 非 JSON 也继续,下面的断言会把它暴露出来
  }

  const activities = Array.isArray(body.activities) ? body.activities : []
  const checks: Check[] = []

  checks.push({ name: 'HTTP 200', ok: status === 200, detail: `实际 ${status}` })
  checks.push({
    name: '走的是干跑分支(不写库)',
    ok: body.probe === true,
    detail: body.probe === true ? 'probe=true' : `未标记 probe(响应:${raw.slice(0, 120) || '空'})`,
  })
  checks.push({
    name: 'Keep 侧至少有记录可拉',
    ok: typeof body.count === 'number' && body.count >= 1,
    detail: `count=${body.count ?? '缺失'}`,
  })
  checks.push({
    name: 'count 与 activities 条数一致',
    ok: typeof body.count === 'number' && body.count === activities.length,
    detail: `count=${body.count ?? '?'} / 实际 ${activities.length} 条`,
  })

  const missing = activities.filter(a => !a.id || !a.title || !a.startTime || a.durationSec == null || a.distanceM == null)
  checks.push({
    name: '关键字段齐全(id/title/startTime/durationSec/distanceM)',
    ok: activities.length > 0 && missing.length === 0,
    detail: missing.length ? `缺字段 ${missing.length} 条` : `${activities.length} 条齐全`,
  })

  // Reason: Keep 的 distance 是米、duration 是秒。这两个单位任一被当成公里/毫秒,
  // 派生配速就会离谱,所以用「配速是否落在人类区间」当单位回归的探针。
  const badPace = activities.filter(a => {
    const p = a.distanceM != null && a.durationSec != null ? paceText(a.distanceM, a.durationSec) : null
    if (!p) return true
    const secPerKm = a.durationSec! / (a.distanceM! / 1000)
    return secPerKm < PACE_MIN_SEC || secPerKm > PACE_MAX_SEC
  })
  checks.push({
    name: `派生配速落在 ${PACE_MIN_SEC / 60}'-${PACE_MAX_SEC / 60}'/km(单位回归探针)`,
    ok: activities.length > 0 && badPace.length === 0,
    detail: badPace.length ? `${badPace.length} 条离谱` : '全部合理',
  })

  const now = Date.now()
  const future = activities.filter(a => {
    const t = a.startTime ? new Date(a.startTime).getTime() : NaN
    return Number.isNaN(t) || t > now + 6 * 3600_000 // 容 6 小时时区差
  })
  checks.push({
    name: 'startTime 可解析且不在未来',
    ok: activities.length > 0 && future.length === 0,
    detail: future.length ? `${future.length} 条时间异常` : '全部正常',
  })

  console.log('')
  for (const [i, c] of checks.entries()) {
    console.log(`  ${c.ok ? '✅' : '❌'} [${i + 1}/${checks.length}] ${c.name}｜${c.detail}`)
  }

  if (activities.length) {
    console.log('\n  拉到的最新记录:')
    console.log('  ' + ['时间', '标题', '距离', '时长', '配速', '均心率', 'GPX'].join('\t'))
    for (const a of activities) {
      const dist = a.distanceM != null ? `${(a.distanceM / 1000).toFixed(2)}km` : '-'
      const dur = a.durationSec != null ? `${Math.round(a.durationSec / 60)}min` : '-'
      const pace = a.distanceM != null && a.durationSec != null ? paceText(a.distanceM, a.durationSec) ?? '-' : '-'
      console.log('  ' + [
        fmtDate(a.startTime),
        a.title ?? '-',
        dist,
        dur,
        pace,
        a.avgHr ?? '-',
        a.hasGpx ? `${a.gpxPoints ?? 0}pts` : '无',
      ].join('\t'))
    }
  }

  const failed = checks.filter(c => !c.ok)
  console.log('')
  if (failed.length) {
    console.log(`[sync-probe] ❌ ${failed.length}/${checks.length} 项未通过(${elapsed}ms)`)
    return 1
  }
  console.log(`[sync-probe] ✅ 全部通过｜${activities.length} 条记录｜${elapsed}ms`)
  console.log('  说明:probe 只登录与读取,没有写库、也没有触发复盘 —— 生产库零副作用。')
  return 0
}

main().then(code => process.exit(code))

// 顶层有 await/需要 module 语义时,显式标成模块(否则 tsc 视角下这是 script)。
export {}
