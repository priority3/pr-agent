/**
 * 数字分身长什么样:今天一份,过去有运动记录的每个月各一份。
 *
 * 全是规则,同样的数据算出同样的样子;每一处都写明为什么(why),页面照着念。
 * 只用事实:身材只认体检报告或他亲口说过的身高体重,不拿跑步数据去猜(他没说过的不往身上长)。
 */
import { asc } from 'drizzle-orm'

import { getActivitiesDb } from '@/lib/db/client'
import { activities } from '@/lib/db/schema'

import { listCheckups } from './checkups'
import { isDrawn, listWear, lookWear, wearText, type LookWear, type Wear } from './persona-wear'
import { keepRaceOfDay, listPlannedRaceDays, raceBasis, type PlannedRaceDays } from './race-history'
import { listRaceGoals } from './race-goals'
import { listRacePlans } from './race-plans'
import { shanghaiDate, shiftDate } from './shanghai-time'

export interface PersonaLook {
  /** 在做什么:坐着歇、没精神、站着、跑、骑车 */
  pose: 'rest' | 'tired' | 'stand' | 'run' | 'ride'
  mood: 'neutral' | 'happy' | 'tired'
  outfit: 'summer' | 'mild' | 'winter'
  /** 身材:-1 很瘦,0 标准,1 很壮 */
  girth: number
  /** 腿部线条:0 没怎么练,1 是他一年里练得最多的时候 */
  tone: number
  /** 胸前的号码布 */
  bib: { name: string; distanceKm: number | null; daysLeft: number | null } | null
  /** 脖子上的奖牌数 */
  medals: number
  /** 他亲口说过的打扮;没说的那几样按 outfit 的季节来 */
  wear?: LookWear
  why: Array<{ part: string; text: string }>
}

export interface PersonaLooks {
  now: PersonaLook
  past: Array<{ month: string; look: PersonaLook }>
}

export interface LookActivity {
  date: string
  type: string
  seconds: number
  distanceKm: number
  raceName: string | null
}

export interface BodyMeasure {
  /** 量的日子;他自己说的没有日期 */
  date: string | null
  heightCm: number
  weightKg: number
  source: string
}

export interface LookInputs {
  today: string
  activities: LookActivity[]
  bodies: BodyMeasure[]
  plannedRaces: PlannedRaceDays
  nextRace: { name: string; date: string | null; distanceKm: number | null } | null
  recovery: string
  wear?: Wear
}

const LOAD_WINDOW_DAYS = 28
/** 几天内动过,就还是那副运动的样子 */
const ACTIVE_DAYS = 3
/** 这么久没动就坐下了 */
const REST_DAYS = 14
/** 亚洲成人标准范围 18.5~24 的中间;上下差 6 就算很瘦 / 很壮 */
const STANDARD_BMI = 21.5
const BMI_SPAN = 6

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value))
const round = (value: number) => Math.round(value * 100) / 100
const daysBetween = (from: string, to: string) => Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000)
const hoursOf = (rows: LookActivity[]) => rows.reduce((sum, row) => sum + row.seconds, 0) / 3600
const hoursText = (hours: number) => (hours < 1 ? `${Math.round(hours * 60)} 分钟` : `${hours.toFixed(1).replace(/\.0$/, '')} 小时`)

type Part = PersonaLook['why'][number]

function outfitOf(month: number): [PersonaLook['outfit'], Part] {
  // Reason: 按国内的季节分。不看当天气温:分身换的是「这阵子穿什么」,不该一天一变。
  if (month >= 5 && month <= 9) return ['summer', { part: '衣服', text: `${month} 月，穿短袖短裤` }]
  if (month === 12 || month <= 2) return ['winter', { part: '衣服', text: `${month} 月，穿外套长裤` }]
  return ['mild', { part: '衣服', text: `${month} 月，长袖配短裤` }]
}

/** 他说过的打扮:哪几样照他说的画,逐条写明;只说了一半的,另一半还按季节。 */
function wearWhy(wear: Wear, month: number, seasonWhy: Part): Part[] {
  const said = (['top', 'bottom'] as const).filter(part => isDrawn(part, wear[part]))
  const clothes = said.map(part => wearText(part, wear[part] ?? {})).join('、')
  const rest = said.length === 1 ? `，${said[0] === 'top' ? '裤子' : '上衣'}按 ${month} 月的季节` : ''
  return [
    said.length ? { part: '衣服', text: `你说过穿${clothes}${rest}` } : seasonWhy,
    ...(isDrawn('shoes', wear.shoes) ? [{ part: '鞋', text: `你说过穿${wearText('shoes', wear.shoes ?? {})}` }] : []),
    ...(isDrawn('hair', wear.hair) ? [{ part: '发型', text: `你说过是${wearText('hair', wear.hair ?? {})}` }] : []),
    ...(wear.glasses ? [{ part: '眼镜', text: `你说过${wearText('glasses', wear.glasses)}` }] : []),
  ]
}

function girthOf(bodies: BodyMeasure[], asOf: string): [number, Part] {
  // 那时候最近量的一次;都在之后量的就用最早那次
  const byDate = [...bodies].sort((a, b) => (b.date ?? '9').localeCompare(a.date ?? '9'))
  const body = byDate.find(({ date }) => !date || date <= asOf) ?? byDate.at(-1)
  if (!body) return [0, { part: '身材', text: '还没有身高体重，先按标准身材画' }]
  const bmi = body.weightKg / (body.heightCm / 100) ** 2
  return [round(clamp((bmi - STANDARD_BMI) / BMI_SPAN, -1, 1)), { part: '身材', text: `按${body.source}里的身高体重画` }]
}

function medalsOf(input: LookInputs, asOf: string): [number, Part[]] {
  const races = keepRaceOfDay(input.activities.filter(row => row.date <= asOf && (row.raceName || row.type === 'running')))
    .filter(row => row.raceName || raceBasis(row, input.plannedRaces, { includeLongRuns: false }))
  return [races.length, races.length ? [{ part: '奖牌', text: `跑完过 ${races.length} 场比赛` }] : []]
}

function toneOf(hours: number, best: number, when: string): [number, Part[]] {
  if (!best) return [0, []]
  const share = clamp(hours / best, 0, 1)
  const amount = hours ? `${when}动了 ${hoursText(hours)}` : `${when}没有运动`
  return [round(share), [{ part: '腿部线条', text: share === 1 ? `${amount}，是这一年最多的时候` : `${amount}，最多的时候有 ${hoursText(best)}` }]]
}

/** 正在做什么。 */
function poseNow({ activities: rows, today, recovery }: LookInputs): [PersonaLook['pose'], Part] {
  const last = rows.at(-1)
  const ago = last ? daysBetween(last.date, today) : null
  if (recovery === 'poor') return ['tired', { part: '动作', text: '昨晚恢复得不好，没什么精神' }]
  if (ago === null) return ['rest', { part: '动作', text: '还没有运动记录，先坐着' }]
  const when = ago === 0 ? '今天' : ago === 1 ? '昨天' : `${ago} 天前`
  if (ago <= ACTIVE_DAYS && last?.type === 'running') return ['run', { part: '动作', text: `${when}刚跑过步` }]
  if (ago <= ACTIVE_DAYS && last?.type === 'cycling') return ['ride', { part: '动作', text: `${when}刚骑过车` }]
  if (ago >= REST_DAYS) return ['rest', { part: '动作', text: `${ago} 天没运动了，坐着歇会儿` }]
  return ['stand', { part: '动作', text: `上次运动是${when}，站着活动活动` }]
}

/** 那个月主要在做什么:按花的时间比,不按次数。 */
function poseOfMonth(rows: LookActivity[]): [PersonaLook['pose'], Part] {
  const runs = rows.filter(row => row.type === 'running')
  const rides = rows.filter(row => row.type === 'cycling')
  const describe = (list: LookActivity[], verb: string) =>
    list.length ? [`${verb}了 ${list.length} 次、${Math.round(list.reduce((sum, row) => sum + row.distanceKm, 0))} 公里`] : []
  const text = [...describe(runs, '跑'), ...describe(rides, '骑')].join('，') || `运动了 ${rows.length} 次`
  const pose = !runs.length && !rides.length ? 'stand' : hoursOf(rides) > hoursOf(runs) ? 'ride' : 'run'
  return [pose, { part: '动作', text }]
}

export function buildLooks(input: LookInputs): PersonaLooks {
  const rows = [...input.activities].sort((a, b) => a.date.localeCompare(b.date))
  const inputs = { ...input, activities: rows }
  const thisMonth = input.today.slice(0, 7)
  const months = new Map<string, LookActivity[]>()
  // 只看最近一年:奖牌要数全部,「最多的时候」和往月只跟这一年比
  const firstMonth = shiftDate(`${thisMonth}-01`, -365).slice(0, 7)
  for (const row of rows) {
    const month = row.date.slice(0, 7)
    if (month >= firstMonth) months.set(month, [...(months.get(month) ?? []), row])
  }

  const recent = hoursOf(rows.filter(row => row.date > shiftDate(input.today, -LOAD_WINDOW_DAYS)))
  const best = Math.max(recent, ...[...months.values()].map(hoursOf))

  const [pose, poseWhy] = poseNow(inputs)
  const month = Number(input.today.slice(5, 7))
  const [outfit, outfitWhy] = outfitOf(month)
  const wear = lookWear(input.wear ?? {})
  const [girth, girthWhy] = girthOf(input.bodies, input.today)
  const [tone, toneWhy] = toneOf(recent, best, '最近 4 周')
  const [medals, medalsWhy] = medalsOf(inputs, input.today)
  const race = input.nextRace
  const daysLeft = race?.date ? daysBetween(input.today, race.date) : null
  const now: PersonaLook = {
    pose,
    mood: input.recovery === 'poor' ? 'tired' : input.recovery === 'good' || pose === 'run' || pose === 'ride' ? 'happy' : 'neutral',
    outfit,
    girth,
    tone,
    bib: race && { name: race.name, distanceKm: race.distanceKm, daysLeft },
    medals,
    ...(wear ? { wear } : {}),
    why: [
      poseWhy, ...wearWhy(input.wear ?? {}, month, outfitWhy),
      ...(race ? [{ part: '号码布', text: `${race.name}，${daysLeft === null ? '日期还没定' : daysLeft === 0 ? '就是今天' : `还有 ${daysLeft} 天`}` }] : []),
      ...toneWhy, girthWhy, ...medalsWhy,
    ],
  }

  const past = [...months.entries()].filter(([month]) => month < thisMonth).map(([month, list]) => {
    const end = `${month}-31`
    const [monthPose, monthPoseWhy] = poseOfMonth(list)
    const [monthOutfit, monthOutfitWhy] = outfitOf(Number(month.slice(5)))
    const [monthGirth, monthGirthWhy] = girthOf(input.bodies, end)
    const [monthTone, monthToneWhy] = toneOf(hoursOf(list), best, '这个月')
    const [monthMedals, monthMedalsWhy] = medalsOf(inputs, end)
    return {
      month,
      look: {
        pose: monthPose, mood: monthPose === 'stand' ? 'neutral' as const : 'happy' as const, outfit: monthOutfit,
        girth: monthGirth, tone: monthTone, bib: null, medals: monthMedals,
        why: [monthPoseWhy, monthOutfitWhy, ...monthToneWhy, monthGirthWhy, ...monthMedalsWhy],
      },
    }
  })
  return { now, past }
}

// ── 取数 ──

/** 每份体检报告里的身高体重;缺一个就不算。 */
async function measuredBodies(): Promise<BodyMeasure[]> {
  return (await listCheckups()).flatMap(({ date, items }) => {
    const read = (name: string) => Number.parseFloat(items.find(item => item.name === name)?.value ?? '')
    const [heightCm, weightKg] = [read('身高'), read('体重')]
    return heightCm >= 100 && heightCm <= 230 && weightKg >= 30 && weightKg <= 200 ? [{ date, heightCm, weightKg, source: '体检报告' }] : []
  })
}

/** 下一场比赛。正式目标和聊天里说过的计划都算;日期没定的排在后面。 */
async function nextRace(today: string): Promise<LookInputs['nextRace']> {
  const [plans, goals] = await Promise.all([listRacePlans(), listRaceGoals()])
  const races = [
    ...goals.map(goal => ({ name: goal.name, date: shanghaiDate(new Date(goal.raceDate)) as string | null, meters: goal.distanceMeters as number | null })),
    ...plans.map(plan => ({ name: plan.name, date: plan.raceDate, meters: plan.distanceMeters })),
  ]
  const next = races.filter(({ date }) => !date || date >= today).sort((a, b) => (a.date ?? '9').localeCompare(b.date ?? '9'))[0]
  return next ? { name: next.name, date: next.date, distanceKm: next.meters && Math.round(next.meters / 100) / 10 } : null
}

export async function loadLooks({ recovery, said }: { recovery: string; said: BodyMeasure | null }): Promise<PersonaLooks> {
  const today = shanghaiDate()
  const db = await getActivitiesDb()
  const [rows, bodies, plannedRaces, race, wear] = await Promise.all([
    db.select({
      startTime: activities.startTime, type: activities.type, duration: activities.duration, distance: activities.distance, raceName: activities.raceName,
    }).from(activities).orderBy(asc(activities.startTime)),
    measuredBodies(),
    listPlannedRaceDays(),
    nextRace(today),
    listWear(),
  ])
  return buildLooks({
    today,
    recovery,
    bodies: said ? [said, ...bodies] : bodies,
    plannedRaces,
    nextRace: race,
    wear,
    activities: rows.map(row => ({
      date: shanghaiDate(row.startTime), type: row.type, seconds: Number(row.duration) || 0, distanceKm: (Number(row.distance) || 0) / 1000, raceName: row.raceName,
    })),
  })
}
