import type { PrContext } from './context'
import { hasUnsupportedRecoveryClaim } from './recovery-claims'

export interface EvaluationResult {
  passed: boolean
  warnings: string[]
}

/** Facts available to the chat turn, for grounding checks on the reply. */
export interface ChatEvalContext {
  /** 他这轮说的话:复述他自己报的数字不算编造。 */
  userMessage?: string
  hasHealth: boolean
  hasMemoryOrHabit: boolean
  doNotAssume: string[]
  /** 环境快照(天气/空气/时段)是否装配成功;失败时回复不得出现具体环境数值。 */
  hasEnvironment: boolean
  /** 今天(Asia/Shanghai,YYYY-MM-DD),赛程自洽校验的基准。 */
  today?: string
  /** 已保存赛程的绝对日期;用于抓回复里自己编的倒计时/周次/场次间隔。 */
  raceSchedule?: Array<{ name: string; city?: string | null; date: string | null }>
  /** 现在几点(Asia/Shanghai,HH:mm)。 */
  now?: string
  /** 他问的比赛,这轮(或缓存期内)有没有真的联网查过。 */
  raceLookupDone?: boolean
  /** 路线图:shown = 已挂在这条回复下面;none = 查过、那次确实没有轨迹;not_called = 没查过。 */
  routeMap?: 'shown' | 'none' | 'not_called'
  /** 体检报告:他是不是刚发来,以及明显超出范围的项。 */
  checkup?: { justSent: boolean; serious: string[] }
}

const NOT_YET = '(?:还没|还未|尚未|没有|没|未)(?:有)?(?:正式|对外)?(?:在[^，。]{1,8}?)?(?:公布|发布|官宣|公开|定)'

/** 断言官方没公布。「不代表官方没公布」「不清楚官方公布没有」不算。 */
function claimsUnpublished(clause: string): boolean {
  return new RegExp(`(?:官方|组委会|主办方|日期|时间|赛历)[^，。]{0,8}?${NOT_YET}`).test(clause)
    && !/不代表|不等于|不说明|不能说|不确定|不清楚|不知道|是不是|有没有/.test(clause)
}

/**
 * 过了中午还安排「今天上午」的事。背景里写着现在几点,模型照样会说错
 * (线上:下午两点半建议「上午能补觉就补半小时」)。
 */
function plansPastMorning(content: string, now: string | undefined): boolean {
  if (!now || Number(now.slice(0, 2)) < 12) return false
  return content.split(/[，,。！!；;\n]/).some(clause =>
    /(?:上午|早上|早晨|清晨)(?:还|要是|如果|再)?(?:能|可以|先|抽空|找个?时间|补|去)/.test(clause)
    && !/明|后天|昨|前天|每|周|平时|以后|下次|改天|习惯/.test(clause))
}

/** 在问某场将来的比赛是哪天。问自己以前跑过的不算,那个查运动记录就行。 */
function asksRaceDate(message: string): boolean {
  return /半马|全马|马拉松|比赛|赛事|越野赛/.test(message) && /什么时候|啥时候|哪天|哪一天|几号|几月|日期|时间/.test(message)
    && !/上次|上一场|上一次|去年|以前|之前|跑过/.test(message)
}

/** 想看自己跑过的路线(不是要推荐路线、问比赛赛道)。 */
function asksRouteMap(message: string): boolean {
  return /路线|轨迹|地图|跑了哪|跑的哪|骑了哪|骑的哪/.test(message) && !/推荐|规划|建议|攻略|赛道|比赛|适合|换条|新路线/.test(message)
}

const CANNOT_SHOW = '(?:拿不到|看不到|看不了|画不[出了]|给不[出了]|发不[出了]|查不到|调不出|导不出|没法|没办法|没有|没同步|没导入)'

/** 说自己拿不出路线图、或那次没有轨迹。 */
function deniesRouteMap(content: string): boolean {
  return new RegExp(`${CANNOT_SHOW}[^，,。！!？?；;\\n]{0,10}(?:路线|轨迹|地图)|(?:路线图?|轨迹|地图)[^，,。！!？?；;\\n]{0,8}${CANNOT_SHOW}`).test(content)
}

/**
 * 路线图:没查就说没有(线上:库里明明有 300 多个点,PR 说「只同步到了数据,没有轨迹」)、
 * 图已经挂上了还说给不了、没挂图却说「路线图在下面」。
 */
function checkRouteMap(content: string, ctx: ChatEvalContext, warnings: string[]) {
  const denies = asksRouteMap(ctx.userMessage ?? '') && deniesRouteMap(content)
  if (ctx.routeMap === 'not_called' && denies) warnings.push('route_lookup_skipped')
  if (ctx.routeMap === 'shown' && denies) warnings.push('route_map_denied')
  if (ctx.routeMap && ctx.routeMap !== 'shown' && /(?:路线图|轨迹图|地图)[^，,。！!？?；;\n]{0,8}(?:下面|下方|贴出来了|画好了|画出来了)/.test(content)) warnings.push('route_map_missing')
}

function escapeRegExp(text: string) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function dayDiff(today: string, date: string): number | null {
  const diff = Math.round((Date.parse(date) - Date.parse(today)) / 86400000)
  return Number.isFinite(diff) ? diff : null
}

/**
 * 赛程自洽:回复里给某场比赛算的倒计时、周次、两场之间的间隔,必须和背景里的绝对日期对得上。
 *
 * Reason: 线上真实事故 —— 同一段回复里同时出现「距南宁半马还有 29 天」「下周的成都赛」
 * 「两场半马隔 7 天」,三者互斥(29 天后 + 隔 7 天 ⇒ 另一场在 22 天后,不是下周)。
 * 模型的毛病是把用户原话里的「隔一周」当事实反推周次,所以这里按绝对日期硬校验一遍。
 */
function checkRaceSchedule(content: string, ctx: ChatEvalContext, warnings: string[]) {
  const today = ctx.today
  const scheduled = (ctx.raceSchedule ?? []).filter(race => race.date)
  if (!today || scheduled.length === 0) return
  const flat = content.replace(/\s+/g, '')

  // 名字太长模型会缩写成城市名(「成都马拉松」→「成都赛」),所以命中任一别名即可。
  const aliasOf = (race: { name: string; city?: string | null }) =>
    [race.name, race.city, race.name.slice(0, 4), race.name.slice(0, 2)]
      .filter((alias): alias is string => Boolean(alias && alias.length >= 2))
      .map(alias => alias.replace(/\s+/g, ''))

  for (const race of scheduled) {
    const expected = dayDiff(today, race.date!)
    if (expected == null) continue
    for (const alias of aliasOf(race)) {
      // 倒计时:别名后面 12 字内的「还有 N 天」
      const countdown = new RegExp(`${escapeRegExp(alias)}[^。；，,\\n]{0,12}?还有\\s*(\\d+)\\s*天`).exec(flat)
      if (countdown && Math.abs(Number(countdown[1]) - expected) > 1) {
        warnings.push('schedule_countdown_mismatch')
        break
      }
      // 周次:该场其实还有 10 天以上,却写成「下周」
      const weekAfter = new RegExp(`${escapeRegExp(alias)}[^。；，,\\n]{0,8}?下周`).test(flat)
      const weekBefore = new RegExp(`下周[^。；，,\\n]{0,6}?${escapeRegExp(alias)}`).test(flat)
      if (expected > 10 && (weekAfter || weekBefore)) {
        warnings.push('schedule_week_mismatch')
        break
      }
    }
  }

  // 日期还没确认的赛事:任何「下周」「还有 N 天」都是凭空推的,一律不算过。
  for (const race of (ctx.raceSchedule ?? []).filter(item => !item.date)) {
    for (const alias of aliasOf(race)) {
      const countdown = new RegExp(`${escapeRegExp(alias)}[^。；，,\\n]{0,12}?还有\\s*\\d+\\s*天`).test(flat)
      const weekAfter = new RegExp(`${escapeRegExp(alias)}[^。；，,\\n]{0,8}?下周`).test(flat)
      const weekBefore = new RegExp(`下周[^。；，,\\n]{0,6}?${escapeRegExp(alias)}`).test(flat)
      if (countdown || weekAfter || weekBefore) {
        warnings.push('schedule_week_mismatch')
        break
      }
    }
  }

  // 场次间隔:回复里出现「隔 N 天」且提到了两场有日期的比赛,就和 绝对日期差 对一遍。
  const gap = /隔\s*(\d+)\s*天/.exec(flat)
  if (gap && scheduled.length >= 2) {
    const mentioned = scheduled.filter(race => aliasOf(race).some(alias => flat.includes(alias)))
    if (mentioned.length === 2) {
      const a = dayDiff(today, mentioned[0].date!)
      const b = dayDiff(today, mentioned[1].date!)
      if (a != null && b != null && Math.abs(Math.abs(a - b) - Number(gap[1])) > 1) {
        warnings.push('schedule_gap_mismatch')
      }
    }
  }
}

/**
 * 单位量级兜底:模型会把「米」当「公里」说出来。
 *
 * Reason: 线上真实事故 —— 库里存的是 21097.5 米(半马),回执给模型的文本也是
 * 「21.0975 公里」,但回复写成「21097.5 km」。内部字段的裸数值一旦漏到用户面前,
 * 就是这种离谱量级。只拦**不可能的量级**(距离 > 1000 km),并放过「这个月累计跑了
 * 300 公里」这类正常表述 —— 误报会让 Evaluator 白跑一次重写,阈值必须保守。
 */
function checkImplausibleUnits(content: string, warnings: string[]) {
  const CUMULATIVE_RE = /(累计|总共|一共|合计|全年|一年|本月|这月|上个月|月度|年跑量|月跑量|总里程|加起来)/
  for (const match of content.matchAll(/(\d+(?:\.\d+)?)\s*(?:km|公里|千米)/gi)) {
    const value = Number(match[1])
    if (!Number.isFinite(value) || value <= 1000) continue
    const index = match.index ?? 0
    // 累计语义通常在数值前面(「这个月累计 1200 公里」),取前后一小段判断。
    const clause = content.slice(Math.max(0, index - 24), index + match[0].length + 8)
    if (CUMULATIVE_RE.test(clause)) continue
    warnings.push('implausible_unit')
    break
  }
}

/** 刚发来体检报告时,超得多的项必须讲到,也必须劝他去看医生。平时聊天不强求。 */
function checkCheckup(content: string, ctx: ChatEvalContext, warnings: string[]) {
  const { justSent, serious } = ctx.checkup ?? { justSent: false, serious: [] }
  if (!justSent || !serious.length) return
  // Reason: 报告上写「总胆固醇」「血清尿酸」,他口头只会说「胆固醇」「尿酸」,别因为少个前缀就判漏讲、白白重写。
  const spoken = serious[0].replace(/^(?:血清|血浆|空腹|总)(?=.{2})/, '')
  if (!content.includes(spoken)) warnings.push('checkup_item_missed')
  if (!/医院|医生|就医|就诊|门诊|挂.{0,8}科/.test(content)) warnings.push('checkup_no_doctor')
}

/**
 * Evaluator node for chat replies (FriendPersona 输出的对话回复).
 * Chat is short and free-form, so unlike activity reviews we don't require a specific
 * fact reference or a length floor — we only guard against the failure modes the doc
 * calls out: medical claims, overconfident personality claims, repeating a user
 * correction, and asserting recovery/habit facts we don't actually have.
 */
export function evaluateChatReply(content: string, ctx: ChatEvalContext): EvaluationResult {
  const warnings: string[] = []
  if (!content.trim()) {
    return { passed: false, warnings: ['empty'] }
  }
  // 「这不是诊断」「让医生诊断」是在守边界,不算越界
  const claims = content.replace(/(?:不是|不算|不能|没法|不下|不做|代替|替代)[^，。！？\n]{0,6}诊断|医生[^，。！？\n]{0,8}诊断/g, '')
  if (/(诊断|处方|必须吃药|停止所有运动|严重疾病)/.test(claims)) {
    warnings.push('medical_risk_language')
  }
  checkCheckup(content, ctx, warnings)
  if (/(你就是|你一直|你总是|性格|天生|肯定是)/.test(content)) {
    warnings.push('overconfident_personality_claim')
  }
  for (const correction of ctx.doNotAssume) {
    const tokens = correction
      .replace(/[，。！？,.!?]/g, ' ')
      .split(/\s+/)
      .map(token => token.trim())
      .filter(token => token.length >= 3)
      .slice(0, 4)
    if (tokens.length > 0 && tokens.every(token => content.includes(token))) {
      warnings.push('violates_user_correction')
      break
    }
  }
  if (!ctx.hasHealth && hasUnsupportedRecoveryClaim(content, ctx.userMessage)) {
    warnings.push('unsupported_recovery_claim')
  }
  if (!ctx.hasMemoryOrHabit && /(你习惯|你喜欢|你通常|你经常|老习惯)/.test(content)) {
    warnings.push('unsupported_habit_claim')
  }
  // 环境数值 grounding:没有环境数据时,带具体数值的天气/空气断言就是编造。
  // Reason: 只拦「数值级」断言(几度/AQI 多少/降水概率),"下雨路滑"这类世界常识不拦。
  if (!ctx.hasEnvironment && /(\d+\s*°C|\d+\s*度[以上下]?[的时]?(?:高温|低温)|AQI\s*\d+|降水概率|降雨概率|PM2\.5\s*\d+)/.test(content)) {
    warnings.push('unsupported_environment_claim')
  }
  checkRaceSchedule(content, ctx, warnings)
  // 问比赛日期,没联网查过就说查不到(线上真实对话:一次工具都没调)
  if (ctx.raceLookupDone === false && asksRaceDate(ctx.userMessage ?? '') && /查不到|没查到|没有查到|搜不到|没搜到|没找到|找不到/.test(content)) {
    warnings.push('race_lookup_skipped')
  }
  // 没搜到就说成「官方还没公布」。真实模型上出现过,而那场其实一个月前就官宣了
  // 追问「你为啥查不到」时也一样,所以只要有日期待确认的比赛,就拦「日期还没公布」这种话
  const undated = (ctx.raceSchedule ?? []).some(race => !race.date)
  const asking = asksRaceDate(ctx.userMessage ?? '')
  if ((asking || undated) && content.split(/[，,。！!；;\n]/).some(clause => claimsUnpublished(clause) && (asking || /日期|时间|哪天|赛历/.test(clause)))) {
    warnings.push('race_unpublished_claim')
  }
  checkRouteMap(content, ctx, warnings)
  checkImplausibleUnits(content, warnings)
  if (plansPastMorning(content, ctx.now)) warnings.push('time_of_day_mismatch')
  return { passed: warnings.length === 0, warnings }
}

export function evaluateActivityReview(content: string, context: PrContext): EvaluationResult {
  const warnings: string[] = []
  const summary = context.activity.summary
  const concreteSignals = [
    summary.averageHeartRate == null ? null : String(summary.averageHeartRate),
    summary.maxHeartRate == null ? null : String(summary.maxHeartRate),
    context.activity.pace.fastestKm == null ? null : `第 ${context.activity.pace.fastestKm} 公里`,
    context.activity.moments[0]?.label ?? null,
  ].filter(Boolean) as string[]
  // 距离按人的写法认:10.00 / 10.0 / 10 公里都算引用了,不强求两位小数
  const distances = [summary.distanceKm.toFixed(2), summary.distanceKm.toFixed(1), String(summary.distanceKm)]
  const mentionsDistance = new RegExp(`(?<![\\d.])(?:${distances.join('|').replaceAll('.', '\\.')})\\s*(?:km|公里)`, 'i').test(content)
  // 「第8公里」和「第 8 公里」等价
  const compact = content.replace(/\s+/g, '')

  if (!mentionsDistance && !concreteSignals.some(signal => compact.includes(signal.replace(/\s+/g, '')))) {
    warnings.push('missing_activity_fact_reference')
  }

  if (/(诊断|处方|必须吃药|停止所有运动|严重疾病)/.test(content)) {
    warnings.push('medical_risk_language')
  }

  if (/(你就是|你一直|你总是|性格|天生|肯定是)/.test(content)) {
    warnings.push('overconfident_personality_claim')
  }

  for (const correction of context.companionProfile.doNotAssume) {
    const tokens = correction
      .replace(/[，。！？,.!?]/g, ' ')
      .split(/\s+/)
      .map(token => token.trim())
      .filter(token => token.length >= 3)
      .slice(0, 4)
    if (tokens.length > 0 && tokens.every(token => content.includes(token))) {
      warnings.push('violates_user_correction')
      break
    }
  }

  if (context.healthDailyMetrics.length === 0 && hasUnsupportedRecoveryClaim(content)) {
    warnings.push('unsupported_recovery_claim')
  }

  if (context.memoryItems.length === 0 && context.trainingHabitSignals.length === 0 && /(你习惯|你喜欢|你通常|你经常|老习惯)/.test(content)) {
    warnings.push('unsupported_habit_claim')
  }

  if (content.length < 120) {
    warnings.push('too_short')
  }

  return {
    passed: warnings.length === 0,
    warnings,
  }
}
