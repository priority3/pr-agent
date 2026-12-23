import { getRaceGoalContext, raceGoalSummary } from '../race-goals'
import { dateTag, mentionsRace, raceDateLines } from '../race-date-research'
import { getRacePlan, listRacePlans } from '../race-plans'
import { raceResearchLines, researchRaceDateByName, researchRacePlan } from '../race-research'
import { z } from 'zod'

import type { ChatContextInput, ContextProvider } from './types'

/**
 * 相对今天的距离标注(Asia/Shanghai)。
 *
 * Reason: 赛事日期过去之后,模型极易把"下个月18号"这类原话按今天重新推算、再把已过去的
 * 日期顺移到下个月 —— 线上就出现过把 10-18 说成 11-18(2026-10-20 的对话)。把"已过去 N 天"
 * 显式写在日期旁边,模型没有顺移的空间。
 *
 * today 取注入值(与 prompt 里「今天」同一来源),评测/回放才可复现;解析失败回落真实时钟。
 */
function todayShanghai(injected?: string): string {
  const fromInjected = injected?.match(/\d{4}-\d{2}-\d{2}/)?.[0]
  if (fromInjected) return fromInjected
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(new Date())
}

/** 比赛目标(迁自 chat.ts goalLines)。data.goalLines 供回复落库/快照复用。 */
export const raceGoalsProvider: ContextProvider = {
  key: 'goals',
  priority: 60,
  load: async (input: ChatContextInput) => {
    const today = todayShanghai(input?.today)
    const [goals, plans] = await Promise.all([getRaceGoalContext(20), listRacePlans()])
    const goalLines = goals.map(goal => `${raceGoalSummary(goal)}；日期 ${goal.raceDate}${dateTag(goal.raceDate, today)}；${goal.distanceMeters / 1000} 公里；目标 ${goal.targetType}${goal.targetTimeSec ? ` ${goal.targetTimeSec} 秒` : ''}；优先级 ${goal.priority}`)
    const planLines = plans.flatMap(plan => [
      `用户赛事计划 ${plan.id}：${plan.name}；${plan.raceDate ?? '日期待确认'}${dateTag(plan.raceDate, today)}；${plan.city ?? '地点待确认'}；${plan.distanceMeters == null ? '距离待确认' : `${plan.distanceMeters / 1000} 公里`}；${plan.status}`,
      // 原话要保留(可追溯),但必须说明"已换算":否则模型会拿今天重算「下个月18号」。
      ...plan.evidence.slice(-2).map(evidence => `用户来源 ${evidence.source}，消息 ${evidence.messageId}，发送于 ${evidence.messageCreatedAt}，日期参考 ${evidence.dateReference ?? '未知'}；原话（其中相对日期已按发送时间换算成上面的绝对日期，勿按今天重算）：${JSON.stringify(evidence.quote)}`),
      // 没有日期时只查过日期,别的资料没查 —— 不能把它们列成「未查到」
      ...(plan.raceDate ? raceResearchLines(plan.research) : raceDateLines(plan.research, today)),
    ])
    const upcoming = plans.filter(plan => plan.status === 'active' && plan.raceDate).sort((a, b) => a.raceDate!.localeCompare(b.raceDate!))
    const undated = plans.filter(plan => plan.status === 'active' && !plan.raceDate)
    // Reason: 模型会把用户原话里的「隔一周」「下周」当事实,和倒计时拼出互斥的时间线
    // (线上:南宁 29 天后 +「下周的成都赛」+「两场隔 7 天」)。修法是补事实,不是加守则:
    // 每场的倒计时计划行里已有(dateTag),这里只补它缺的两样 —— 场次间隔、日期待确认标记,
    // 且**不带任何指令文字**(口径讲法在提示词的"本轮才适用"块,间隔/周次的硬校验在
    // evaluator 的 checkRaceSchedule)。事实块保持纯数据。
    const gapLines = upcoming.slice(1).map((plan, index) => {
      const days = Math.round((Date.parse(plan.raceDate!) - Date.parse(upcoming[index].raceDate!)) / 86400000)
      return `- ${upcoming[index].name} → ${plan.name} 相隔 ${days} 天`
    })
    const undatedLines = undated.map(plan => `- ${plan.name}：日期待确认`)
    return {
      key: 'goals',
      title: '# 比赛目标',
      lines: [
        ...(goalLines.length ? goalLines.map(line => `- ${line}`) : ['- 无正式目标']),
        ...planLines,
        ...gapLines,
        ...undatedLines,
      ],
      data: { goalLines, plans },
    }
  },
  tools: [{
    name: 'query_race_details',
    description: '联网查赛事:比赛日期，以及带来源的路线、海拔、累计爬升、坡段、补给和关门时间。planId 查背景里已保存的那场（没有日期的先查日期）；没保存过的用 raceName（带上年份，如「2027仁寿半马」）和 city 查日期。refresh 重新查询；他发来资料链接时放进 sourceUrls。无参数列出已保存的计划。',
    inputSchema: { type: 'object', properties: {
      planId: { type: 'string' }, raceName: { type: 'string' }, city: { type: 'string' }, refresh: { type: 'boolean' },
      sourceUrls: { type: 'array', items: { type: 'string' }, maxItems: 6 },
    } },
  }],
  executeTool: async (_name, input) => {
    const parsed = z.object({ planId: z.string().optional(), raceName: z.string().trim().min(2).max(120).optional(), city: z.string().trim().max(80).optional(), refresh: z.boolean().optional(), sourceUrls: z.array(z.string().url()).max(6).optional() }).safeParse(input)
    if (!parsed.success) return JSON.stringify({ error: '赛事查询参数无效' })
    try {
      const { planId, raceName, city, refresh, sourceUrls } = parsed.data
      if (!planId && !raceName) return JSON.stringify({ plans: await listRacePlans() })
      // 按名字问的如果其实存过,就用存过的那条,结果才能留下来
      const plan = planId ? await getRacePlan(planId) : (await listRacePlans()).find(item => mentionsRace(item, raceName!)) ?? null
      if (planId && !plan) return JSON.stringify({ error: '赛事计划不存在' })
      const research = plan ? await researchRacePlan(plan.id, { force: refresh, sourceUrls }) : await researchRaceDateByName({ name: raceName!, city }, sourceUrls)
      if (plan?.raceDate) return JSON.stringify(research)
      return JSON.stringify({ race: plan?.name ?? raceName, saved: Boolean(plan), result: raceDateLines(research, todayShanghai()) })
    } catch (error) {
      return JSON.stringify({ error: (error as Error).message })
    }
  },
}
