import { z } from 'zod'

import { queryActivityContext, type RecentActivityContext } from '../activity-query'
import { attachRouteMap } from '../chat-turn'

import type { ContextProvider } from './types'

/** 一条回复最多挂几张图(同一天练了好几次时)。 */
const MAX_MAPS = 3
/** 这次没有轨迹时,往前找多少次看看哪次有。 */
const LOOK_BACK = 30

const inputSchema = z.object({
  type: z.enum(['running', 'cycling', 'walking']).optional(),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
})

/** 起点来自轨迹,有起点就有轨迹。 */
const hasRoute = (row: RecentActivityContext) => Boolean(row.startLatLng)

const brief = (row: RecentActivityContext) => ({
  date: row.date,
  startedAt: row.startedAt,
  daysAgo: row.daysAgo,
  type: row.type,
  distanceKm: row.distanceKm,
  durationMin: row.durationMin,
  pace: row.paceText ? `${row.paceText}/km` : null,
})

/** 在聊天里画出某次运动的路线图。只提供工具,不产出上下文区块。 */
export const routeMapProvider: ContextProvider = {
  key: 'route-map',
  priority: 96,
  load: async () => null,
  tools: [{
    name: 'show_route_map',
    description:
      '把某次运动的路线图(地图加轨迹)显示在你这条回复下面。他想看路线图、轨迹、地图,或问那次跑了哪儿、骑了哪儿时用；之前说过拿不到也不算数,调了才知道。不传 date 就是最近一次；要更早的某次,先用 query_activities 找到日期再传 date。',
    inputSchema: {
      type: 'object',
      properties: {
        type: { type: 'string', enum: ['running', 'cycling', 'walking'], description: '运动类型;他说「跑步」就传 running,没说就省略' },
        date: { type: 'string', description: 'YYYY-MM-DD,那次运动的日期;省略 = 最近一次' },
      },
    },
  }],
  executeTool: async (_name, rawInput) => {
    const parsed = inputSchema.safeParse(rawInput ?? {})
    if (!parsed.success) return JSON.stringify({ error: '参数无效:date 要写成 YYYY-MM-DD,type 只能是 running / cycling / walking' })
    const { type, date } = parsed.data

    const rows = await queryActivityContext({ type, date, limit: date ? LOOK_BACK : 1 })
    if (!rows.length) return JSON.stringify({ shown: [], note: date ? '那天没有这类运动记录' : '库里没有这类运动记录' })

    const shown = rows.filter(hasRoute).slice(0, MAX_MAPS)
    if (!shown.length) {
      const latest = date ? undefined : (await queryActivityContext({ type, limit: LOOK_BACK })).find(hasRoute)
      return JSON.stringify({
        shown: [],
        noRoute: rows.map(brief),
        note: '这次没有轨迹(室内运动、手表没开定位都不会有),如实告诉他',
        latestWithRoute: latest ? brief(latest) : undefined,
      })
    }
    // Reason: 图是页面按活动 id 自己取数据画的,这里只登记「挂哪几张」。不在一轮对话里
    // (拿不到会话)就登记不上,那时绝不能告诉模型「已经显示了」。
    if (!shown.every(row => attachRouteMap(row.id))) return JSON.stringify({ error: '现在没法显示路线图' })
    return JSON.stringify({
      shown: shown.map(brief),
      note: '路线图已经放在你这条回复下面,他看得到,能放大;超过一公里的,图下面还有每公里配速,点某一公里图上就标出是哪段路。一句话带过就好,不用描述路线长什么样(你看不到图),更别说拿不到',
    })
  },
}
