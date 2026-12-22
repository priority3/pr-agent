import { getHealthWindow } from '../health'
import { shanghaiDate } from '../shanghai-time'

import type { ContextProvider } from './types'

const SNAPSHOT_DAYS = 7

/**
 * 最近身体数据:快照只带最新一天;趋势/前几天走自带的 query_health_daily 工具
 * (快照渲染迁自 chat.ts healthLine,工具迁自 tools.ts)。
 */
export const healthProvider: ContextProvider = {
  key: 'health',
  priority: 40,
  load: async () => {
    const today = shanghaiDate()
    // 超过一周的读数不能当近况讲;更早的趋势让模型用工具查
    const [latest] = await getHealthWindow(today, SNAPSHOT_DAYS)
    const age = latest ? Math.round((Date.parse(today) - Date.parse(latest.date)) / 86_400_000) : 0
    return {
      key: 'health',
      title: '# 最近身体数据',
      lines: latest
        ? [
            `- ${latest.date}${age > 0 ? `（${age} 天前的数据）` : '（今早）'}：睡 ${latest.sleepMinutes ?? '-'} 分、静息心率 ${latest.restingHr ?? '-'}、HRV ${latest.hrv ?? '-'}、步数 ${latest.steps ?? '-'}、恢复 ${latest.recoveryLabel}`,
          ]
        : [`- 最近 ${SNAPSHOT_DAYS} 天没有身体数据`],
      data: { hasHealth: Boolean(latest) },
    }
  },
  tools: [
    {
      name: 'query_health_daily',
      description:
        '查最近 N 天的每日健康/恢复数据(睡眠、HRV、静息心率、步数、恢复评级)。上下文默认只带最新一天;用户问睡眠/恢复趋势或前几天的情况时用它。',
      inputSchema: {
        type: 'object',
        properties: {
          days: { type: 'number', description: '最近几天,默认 7,最多 30' },
        },
      },
    },
  ],
  executeTool: async (_name, rawInput) => {
    const input = (rawInput ?? {}) as Record<string, unknown>
    const days = Math.min(Math.max(Math.trunc(typeof input.days === 'number' ? input.days : 7), 1), 30)
    const rows = await getHealthWindow(shanghaiDate(), days)
    return JSON.stringify({
      count: rows.length,
      days: rows.map(row => ({
        date: row.date,
        sleepMinutes: row.sleepMinutes,
        hrv: row.hrv,
        restingHr: row.restingHr,
        steps: row.steps,
        recovery: row.recoveryLabel,
      })),
    })
  },
}
