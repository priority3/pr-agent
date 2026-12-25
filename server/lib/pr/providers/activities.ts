import { calculateDistance } from '@/lib/utils'

import {
  getLatestActivityPerType,
  getRecentActivityContext,
  queryActivityContext,
  type RecentActivityContext,
} from '../context'

import { getActivityDetails } from '../activity-details'
import { listPlannedRaceDays, raceBasis } from '../race-history'

import { getHomeLocation, type HomeLocation } from './environment'
import type { ContextProvider } from './types'

const TYPE_LABEL: Record<string, string> = { running: '跑步', cycling: '骑行', walking: '步行' }

function daysAgoLabel(days: number) {
  return days === 0 ? '今天' : days === 1 ? '昨天' : `${days} 天前`
}

/** 最近一次「正经运动」的细节才进常驻上下文:太久以前的、几百米的误触都不值得占字。 */
const DETAIL_MAX_DAYS = 30
const DETAIL_MIN_KM = 1

function activityLine(act: RecentActivityContext) {
  // 存在才追加(控制 token):爬升 <50m 是噪声不值一提;当次天气缺失(未回填)就不占字。
  const climb = act.elevationGainM != null && act.elevationGainM >= 50 ? `，爬升 ${act.elevationGainM} m` : ''
  const weather = act.weather
    ? `，当时 ${act.weather.temperature}°C${act.weather.description ? ` ${act.weather.description}` : ''}`
    : ''
  const race = act.raceName ? `，赛事「${act.raceName}」` : ''
  const title = act.title ? `「${act.title}」` : ''
  const maxHeartRate = act.avgHeartRate && act.maxHeartRate ? `（最高 ${act.maxHeartRate}）` : ''
  return `- ${act.date} ${act.startedAt}（${daysAgoLabel(act.daysAgo)}）：${TYPE_LABEL[act.type] ?? act.type}${title} ${act.distanceKm} km，用时 ${act.durationMin} 分钟${act.paceText ? `，配速 ${act.paceText}/km` : ''}${act.avgHeartRate ? `，平均心率 ${act.avgHeartRate}${maxHeartRate}` : ''}${race}${climb}${weather}`
}

/**
 * 起点相对常跑地点的方位标签。刻意不做反地理编码(零外网新依赖、评测可复现):
 * 系统只给「常跑地点附近 / 离常跑地点约 N km」,真实地名(「龙泉山」)靠记忆/对话补。
 */
function startPlaceLabel(act: RecentActivityContext, home: HomeLocation | null): string | null {
  if (!home || !act.startLatLng) return null
  const km =
    calculateDistance({ lat: home.lat, lon: home.lng }, { lat: act.startLatLng.lat, lon: act.startLatLng.lng }) / 1000
  if (!Number.isFinite(km)) return null
  return km < 3 ? '常跑地点附近' : `离常跑地点约 ${Math.round(km)} km`
}

/** 给模型的读法提示:空结果、以及查比赛时哪些条目没有名字。 */
function resultNote(rows: RecentActivityContext[], raceOnly: boolean): string | undefined {
  if (!rows.length) {
    return raceOnly
      ? '没有标了赛事名、计划过、或够半马距离的记录。短距离比赛可能没标名字,只能说没查到,别断言他没比过'
      : '没有匹配的记录(库里确实没有,可如实告知)'
  }
  if (!raceOnly || rows.every(row => row.raceName)) return undefined
  return '赛事名是自动匹配的,小比赛常常没有名字,没名字不等于不是比赛。计划里记着的,距离也对得上,就按计划里的比赛说;只是够半马距离的,告诉他这场没标名字、问是不是比赛,别替它编一个名字'
}

/**
 * 最近运动记录(手表同步):最近 5 条 + 各类型最近一次补盲区 + 「距上次跑步 N 天」
 * (渲染逻辑迁自 chat.ts,工具迁自 tools.ts)。
 */
export const activitiesProvider: ContextProvider = {
  key: 'activities',
  priority: 50,
  load: async () => {
    const [recent, latestPerType] = await Promise.all([
      getRecentActivityContext(5),
      getLatestActivityPerType(),
    ])
    const lines = recent.map(activityLine)
    // 最近一次的分段和复盘直接铺在它下面:「你上次跑得怎样」是最常聊的,不该每次都先查工具。
    const detailIndex = recent.findIndex(act => act.distanceKm >= DETAIL_MIN_KM && act.daysAgo <= DETAIL_MAX_DAYS)
    if (detailIndex >= 0) {
      const details = await getActivityDetails(recent[detailIndex].id, recent[detailIndex].type)
      lines.splice(
        detailIndex + 1,
        0,
        ...(details.splits ? [`  - 这次的分段：${details.splits}`] : []),
        ...(details.review ? [`  - 你当时写的复盘${details.review}`] : []),
      )
    }
    // 「最近 N 条」窗口可能全被单一类型占满(比如连续骑行),把每种类型的最近一次补进来,
    // 并显式给出"距上次跑步 N 天"——运动伙伴最关键的事实,不能让模型自己推。
    const lastRun = latestPerType.find(act => act.type === 'running')
    if (lastRun) lines.unshift(`- 距上次跑步已 ${lastRun.daysAgo} 天`)
    const extraPerType = latestPerType.filter(
      act => !recent.some(item => item.date === act.date && item.type === act.type),
    )
    if (extraPerType.length) lines.push('（更早的,各类型最近一次）', ...extraPerType.map(activityLine))

    return {
      key: 'activities',
      // 事实块只说事实:工具用法去 schema、行为守则去提示词,这里不再内嵌指令。
      title: '# 最近运动记录',
      lines: lines.length ? lines : ['- 暂无运动记录'],
      data: { recentActivityCount: recent.length, lastRunDaysAgo: lastRun?.daysAgo ?? null },
    }
  },
  tools: [
    {
      name: 'query_activities',
      description:
        '查用户的真实运动记录(手表同步),返回含开始时刻、赛事名称、当次实测天气、爬升、起点相对位置(有轨迹/回填才有)、有没有路线图(hasRoute,要给他看就调 show_route_map);传 date 时还带每公里分段和当时写的复盘。上下文里只有最近几条快照;当用户问"上次跑步/更早的记录/某段时间跑了什么/比赛记录"时用它。时间段用 after + before,比赛记录传 raceOnly=true,复盘具体某一天传 date。返回按时间倒序。',
      inputSchema: {
        type: 'object',
        properties: {
          type: {
            type: 'string',
            enum: ['running', 'cycling', 'walking'],
            description: '运动类型过滤;省略则返回所有类型',
          },
          before: {
            type: 'string',
            description: 'YYYY-MM-DD,只看这一天之前的记录(用返回结果里最早的 date 继续往前翻页)',
          },
          after: {
            type: 'string',
            description: 'YYYY-MM-DD,只看这一天(含)之后的记录,与 before 配合查询月份或训练周期',
          },
          date: {
            type: 'string',
            description: 'YYYY-MM-DD,只看这一天的活动——复盘某天的运动就传它(返回带那次的天气/爬升/分段/复盘)',
          },
          raceOnly: {
            type: 'boolean',
            description:
              '只看比赛:标了赛事名的,加上计划里记着那天有比赛的、没标名但够半马距离的;后两种看每条的 raceBasis',
          },
          limit: { type: 'number', description: '返回条数,默认 5,最多 100；查月份或比赛记录时可传 100' },
        },
      },
    },
  ],
  executeTool: async (_name, rawInput) => {
    const input = (rawInput ?? {}) as Record<string, unknown>
    const raceOnly = input.raceOnly === true
    const plannedRaces = await listPlannedRaceDays()
    const rows = await queryActivityContext({
      type: typeof input.type === 'string' ? input.type : undefined,
      before: typeof input.before === 'string' ? input.before : undefined,
      after: typeof input.after === 'string' ? input.after : undefined,
      date: typeof input.date === 'string' ? input.date : undefined,
      raceOnly,
      plannedRaceDates: [...plannedRaces.keys()],
      limit: typeof input.limit === 'number' ? input.limit : undefined,
    })
    // 常跑地点整次调用只解析一次(有 TTL 缓存,但没必要每行都 await)
    const home = await getHomeLocation().catch(() => null)
    // 细节只在查具体某天时带:查整月时几十条都带会撑爆上下文
    const details = typeof input.date === 'string' ? await Promise.all(rows.map(row => getActivityDetails(row.id, row.type))) : []
    const longest = rows.reduce<RecentActivityContext | null>((current, row) => !current || row.distanceKm > current.distanceKm ? row : current, null)
    return JSON.stringify({
      count: rows.length,
      note: resultNote(rows, raceOnly),
      summary: rows.length
        ? {
            totalDistanceKm: Number(rows.reduce((sum, row) => sum + row.distanceKm, 0).toFixed(2)),
            longestDistanceKm: longest?.distanceKm ?? null,
            longestDate: longest?.date ?? null,
          }
        : null,
      activities: rows.map((row, index) => ({
        date: row.date,
        startedAt: row.startedAt,
        title: row.title ?? undefined,
        daysAgo: row.daysAgo,
        type: row.type,
        distanceKm: row.distanceKm,
        durationMin: row.durationMin,
        pace: row.paceText ? `${row.paceText}/km` : null,
        avgHeartRate: row.avgHeartRate,
        maxHeartRate: row.maxHeartRate,
        raceName: row.raceName,
        // 平时只提示计划过的比赛;「够半马距离」只在专门查比赛时才说,免得每次长距离都被当比赛
        raceBasis: raceBasis(row, plannedRaces, { includeLongRuns: raceOnly }),
        elevationGainM: row.elevationGainM ?? null,
        weather: row.weather
          ? `${row.weather.temperature}°C${row.weather.description ? ` ${row.weather.description}` : ''}(当次实测)`
          : null,
        startPlace: startPlaceLabel(row, home),
        hasRoute: Boolean(row.startLatLng),
        splits: details[index]?.splits ?? undefined,
        review: details[index]?.review ?? undefined,
      })),
    })
  },
}
