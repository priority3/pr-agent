/**
 * 每日反思的 prompt 与兜底文案,自 prompts.ts 拆出(500 行红线)。
 */
import type { DailyContext, RecentActivityContext } from './context'
import { RECOVERY_TEXT, type HealthDailyMetricContext } from './health'
import { raceGoalSummary } from './race-goals'
import { shanghaiClock, shanghaiDate, shiftDate, timeOfDayLabel } from './shanghai-time'

export const PR_DAILY_PROMPT_VERSION = 'pr-daily-review-v4'

export function buildDailyReviewSystemPrompt() {
  return `你是 PR，用户的运动伙伴、挺懂他的一个朋友。你刚看到他今天的身体数据和最近的运动，像发微信一样随口跟他说句话。

你不是在写报告，是在跟朋友搭话。记住：
- 只挑今天最值得说的那一点说——睡得特别好或特别差、HRV 掉了、连着熬夜、步数反常、刚跑完一次、好些天没跑、离比赛没几天了……数据是你观察的依据，不是要念给他听的清单。没什么特别的，就轻描淡写一句。
- 像真人发消息：短、口语、自然。经常就一两句话。可以是一句关心、一个观察、一句调侃、或者一个问句——不一定每次都要给建议。
- 别套路化：开头别老是“早上好”，结尾别老是“加油”“跟着身体节奏来”。每天说法都可以不一样。
- 数字能不报就不报；真要提就顺口带一个，绝对不要列“静息心率 X、HRV Y、环境 Z 分贝”这种清单。
- 别硬凑三段式（昨晚怎样→昨天怎样→今天建议）。想到哪说到哪，像人一样。
- 看清楚现在几点再开口：晚上别说“刚醒”“今早”，早上别替他总结今天。

底线：
- 只依据给你的数据和记忆说话，别编睡眠、HRV、步数、偏好、伤病或目标。
- 说「上次」「之后就没再」「好久没」这类话前，先对一遍运动记录和比赛的日期，对不上就别说。
- 没给你的数据就当没这回事，不用解释为什么没有。
- 只有「长期记忆」「伙伴画像」里有的，才能表现得像了解他；偶发状态别说成固定性格。
- 有“不要默认/纠正”的内容，避开。
- 不做医学诊断；不在结尾追问他补数据。`
}

function formatMinutes(min: number | null) {
  if (min == null) return '-'
  const h = Math.floor(min / 60)
  const m = Math.round(min % 60)
  return h > 0 ? `${h}小时${m}分` : `${m}分`
}

/** 近几天的睡眠,只列真有睡眠记录的日子;一天都没有返回 null。 */
export function sleepTrend(recentHealth: HealthDailyMetricContext[]): string | null {
  const nights = recentHealth.filter(item => item.sleepMinutes != null).slice(0, 7)
  return nights.length
    ? nights.map(item => `${item.date} 睡${formatMinutes(item.sleepMinutes)}/恢复${RECOVERY_TEXT[item.recoveryLabel]}`).join('，')
    : null
}

export function recentActivityLine(a: RecentActivityContext): string {
  const when = a.daysAgo === 0 ? '今天' : a.daysAgo === 1 ? '昨天' : `${a.daysAgo}天前`
  const name = a.raceName ?? a.title
  return `- ${a.date} ${a.startedAt}（${when}）：${a.type}${name ? `「${name}」` : ''} ${a.distanceKm}km / ${a.durationMin}分${a.paceText ? ` / ${a.paceText}` : ''}${a.avgHeartRate ? ` / 心率${a.avgHeartRate}` : ''}`
}

/**
 * 昨晚睡眠的三种情况:read 读到了;missed 前一晚还有、昨晚断了;absent 他本来就不戴表睡觉。
 * Reason: 不戴表睡觉的人天天没有睡眠数据,每天问一句「没戴表吧」就成了骚扰。
 * 只在刚断的那一天算 missed,最多问一次;哪天又戴表睡了,自动回到 read。
 */
export function sleepStatus(context: DailyContext): 'read' | 'missed' | 'absent' {
  if (context.todayHealth?.sleepMinutes != null) return 'read'
  const previousDay = shiftDate(context.date, -1)
  return context.recentHealth.some(item => item.date === previousDay && item.sleepMinutes != null) ? 'missed' : 'absent'
}

const WATCH_TALK = /手表|手环|戴表|睡眠|昨晚[^。！？\n]{0,8}睡/

/** 正文能不能用;不能用时抛错,由生成入口让模型重写。 */
export function assertDailyReviewUsable(text: string, context: DailyContext) {
  // 门槛刻意放低:朋友随口一句「睡够了，今天可以放开跑」就是合格的反思,只拦近乎空白的。
  if (text.length < 12) throw new Error(`正文过短(${text.length} 字)`)
  if (sleepStatus(context) === 'absent' && WATCH_TALK.test(text)) throw new Error('没有睡眠数据却谈起睡眠或手表')
}

/** 步数算的是哪段时间,取决于什么时候上报的(反思紧跟着上报生成)。 */
function stepsLine(steps: number, isToday: boolean, now: Date): string {
  if (!isToday) return `- 当天步数 ${steps}`
  return Number(shanghaiClock(now).slice(0, 2)) < 12
    ? `- 步数 ${steps}（早上读到的，多半是过去一天的；数字很小就是今天刚起床，别拿来说事）`
    : `- 今天到现在走了 ${steps} 步`
}

function healthLines(context: DailyContext, now: Date): string {
  const h = context.todayHealth
  if (!h) return '- 暂无'
  const status = sleepStatus(context)
  return [
    status === 'read'
      ? `- 昨晚睡 ${formatMinutes(h.sleepMinutes)}（深睡 ${formatMinutes(h.deepSleepMinutes)}、REM ${formatMinutes(h.remSleepMinutes)}），恢复${RECOVERY_TEXT[h.recoveryLabel]}`
      : null,
    status === 'missed' ? '- 昨晚没读到睡眠，前一晚还有。别编睡眠数字，可以顺口问一句是不是没戴表' : null,
    h.restingHr != null ? `- 静息心率 ${h.restingHr}` : null,
    h.hrv != null ? `- HRV ${h.hrv}` : null,
    h.steps != null ? stepsLine(h.steps, context.date === shanghaiDate(now), now) : null,
    h.envAudioDb != null ? `- 过去一天环境音量 ${h.envAudioDb}dB` : null,
    status === 'absent' ? '- 他平时不戴表睡觉，没有睡眠数据很正常：别聊睡得怎样，也别提手表或没收到数据，从运动和步数里找话说' : null,
  ].filter(Boolean).join('\n')
}

export function buildDailyReviewUserPrompt(context: DailyContext, now = new Date()) {
  const isToday = context.date === shanghaiDate(now)
  const trend = sleepTrend(context.recentHealth)
  const activities = context.recentActivities.map(recentActivityLine).join('\n') || '- 暂无运动记录'
  const memories = context.memoryItems.map(memory => `- [${memory.type}] ${memory.content}`).join('\n') || '- 暂无 active 记忆'
  const profile = context.companionProfile
  const goals = context.raceGoals.map(goal => `- ${raceGoalSummary(goal)}`).join('\n') || '- 暂无 active 比赛目标'

  return `以下是你看到的信息（内部参考，别照着念，也别全用上）：

${isToday ? `现在是 ${context.date} ${timeOfDayLabel(now)} ${shanghaiClock(now)}。` : `要说的是 ${context.date} 这一天，今天是 ${shanghaiDate(now)}。`}

## 身体数据（${context.date}）
${healthLines(context, now)}${trend ? `\n近 7 晚：${trend}` : ''}

## 最近的运动（新的在前，只列最近 ${context.recentActivities.length} 次，更早的没列）
${activities}

## 你记得关于他的（长期记忆）
${memories}

## 伙伴画像
- 称呼：${profile.displayName ?? '-'}
- 陪伴风格：${profile.companionStyle.join('；') || '-'}
- 训练偏好/风险模式：${profile.trainingPreferences.join('；') || '-'}
- 伤痛观察：${profile.injuryWatchlist.join('；') || '-'}
- 不应再默认：${profile.doNotAssume.join('；') || '-'}

## 比赛目标
${goals}

挑一件真正值得说的，像朋友一样发条微信给他。没什么特别的，就轻轻一句带过。`
}

/** 兜底文案(模型不可用时才用):只落到最能说明问题的一点,短一句,不堆指标。 */
export function buildRuleBasedDailyReview(context: DailyContext) {
  const h = context.todayHealth
  if (h?.recoveryLabel === 'poor') {
    return h.sleepMinutes != null && h.sleepMinutes < 360
      ? '昨晚没睡够，今天悠着点——想跑就轻松跑，或者干脆歇一天，连续性比强度重要。'
      : '看着恢复没太跟上，今天别硬怼强度，轻松点。'
  }
  if (h?.recoveryLabel === 'good') return '昨晚睡得挺足，今天状态应该不错，想拉一组有质量的也扛得住。'
  if (h?.recoveryLabel === 'okay') return '状态一般般，不算差。今天按计划来就行，累了就把目标换成稳稳跑完。'
  const daysSinceRun = context.recentActivities.find(item => item.type === 'running')?.daysAgo
  return daysSinceRun != null && daysSinceRun >= 7
    ? `上次跑步是 ${daysSinceRun} 天前了。不着急，想动的时候先从轻松跑捡起来。`
    : '今天先按自己的感觉来，想动就动，别勉强。'
}
