import { getHealthWindow, hasRecoveryReading, RECOVERY_TEXT, type HealthDailyMetricContext } from '../health'
import { freshnessLine, getHealthFreshness, type HealthFreshness } from '../health-freshness'
import { shanghaiDate } from '../shanghai-time'

import type { ContextProvider } from './types'

const SNAPSHOT_DAYS = 7

/** 只列有读数的项;没戴表时只剩步数,别摆一排「-」让模型去追问。 */
function readings(metric: HealthDailyMetricContext): string {
  return [
    metric.sleepMinutes != null ? `睡 ${metric.sleepMinutes} 分、恢复${RECOVERY_TEXT[metric.recoveryLabel]}` : null,
    metric.restingHr != null ? `静息心率 ${metric.restingHr}` : null,
    metric.hrv != null ? `HRV ${metric.hrv}` : null,
    metric.steps != null ? `步数 ${metric.steps}` : null,
    metric.sleepMinutes == null ? '没有睡眠记录（他没戴表睡觉时就没有，他不问就别提）' : null,
  ].filter(Boolean).join('、')
}

/** 回合编排按它决定检查口径和要不要给「同步身体数据」按钮。 */
export interface HealthBlockData {
  hasHealth: boolean
  freshness: HealthFreshness
}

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
    const [[latest], freshness] = await Promise.all([getHealthWindow(today, SNAPSHOT_DAYS), getHealthFreshness(today)])
    const age = latest ? Math.round((Date.parse(today) - Date.parse(latest.date)) / 86_400_000) : 0
    return {
      key: 'health',
      title: '# 最近身体数据',
      lines: [
        latest
          ? `- ${latest.date}${age > 0 ? `（${age} 天前的数据）` : '（今天）'}：${readings(latest)}`
          : `- 最近 ${SNAPSHOT_DAYS} 天没有身体数据`,
        freshnessLine(freshness),
      ],
      data: { hasHealth: Boolean(latest && hasRecoveryReading(latest)), freshness } satisfies HealthBlockData,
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
    const [rows, freshness] = await Promise.all([getHealthWindow(shanghaiDate(), days), getHealthFreshness()])
    return JSON.stringify({
      todayStatus: freshnessLine(freshness).slice(2),
      count: rows.length,
      days: rows.map(row => ({
        date: row.date,
        sleepMinutes: row.sleepMinutes,
        hrv: row.hrv,
        restingHr: row.restingHr,
        steps: row.steps,
        recovery: RECOVERY_TEXT[row.recoveryLabel],
      })),
    })
  },
}
