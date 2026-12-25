/**
 * 「跑过哪些比赛」回归测试:没标赛事名的比赛不能漏,也不能乱认。
 * 用法:bun run scripts/test-race-history.ts
 * 全程使用临时库和编出来的赛事,不读真实数据、不联网。
 */
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

const directory = await mkdtemp(path.join(tmpdir(), 'pr-race-history-test-'))
for (const key of Object.keys(process.env)) if (/^(ANTHROPIC|OPENAI|PR_|RUNPACEFLOW)/.test(key)) delete process.env[key]
process.env.DATABASE_URL = `file:${directory}/test.db`
delete process.env.DATABASE_AUTH_TOKEN

const { getActivitiesDb } = await import('../server/lib/db/client')
const { activities, memoryItems, racePlans } = await import('../server/lib/db/schema')
const { createRaceGoal } = await import('../server/lib/pr/race-goals')
const { listPlannedRaceDays } = await import('../server/lib/pr/race-history')
const { activitiesProvider } = await import('../server/lib/pr/providers/activities')
const { shanghaiDate, shiftDate } = await import('../server/lib/pr/shanghai-time')

let checks = 0
async function check(name: string, fn: () => void | Promise<void>) {
  await fn()
  checks++
  console.log(`PASS ${name}`)
}

interface Row { date: string; distanceKm: number; raceName: string | null; raceBasis?: string }
interface Result { count: number; note?: string; activities: Row[] }
const query = async (input: object): Promise<Result> => JSON.parse(await activitiesProvider.executeTool!('query_activities', input))
const day = (offset: number) => shiftDate(shanghaiDate(), offset)

try {
  const db = await getActivitiesDb()
  const addActivity = async (id: string, date: string, clock: string, km: number, extra: Partial<typeof activities.$inferInsert> = {}) => {
    const start = new Date(`${date}T${clock}:00+08:00`)
    await db.insert(activities).values({
      id, title: '户外跑步', type: 'running', source: 'test', sourceId: id, startTime: start,
      endTime: new Date(start.getTime() + km * 400_000), duration: km * 400, distance: km * 1000, createdAt: start, ...extra,
    })
  }
  const addGoalMemory = async (id: string, content: string, status = 'active') => {
    await db.insert(memoryItems).values({ id, type: 'goal', status, content, evidenceJson: '[]', confidence: 0.9, source: 'test' })
  }

  await check('空库查比赛:只说没查到,不断言没比过', async () => {
    const result = await query({ raceOnly: true, limit: 10 })
    assert.equal(result.count, 0)
    assert.match(result.note!, /别断言他没比过/)
  })

  await addActivity('named', day(-60), '08:10', 21.9, { raceName: '甲城马拉松' })
  await addActivity('planned', day(-67), '07:30', 21.5)
  await addActivity('planned-warmup', day(-67), '07:00', 3.2)
  await addActivity('long', day(-200), '07:10', 21.2)
  await addActivity('daily', day(-30), '06:30', 10)
  await addActivity('ride', day(-64), '09:00', 48, { type: 'cycling' })
  await addGoalMemory('mem-race', `用户计划参加两场半马：${day(-67)} 在乙城、${day(-60)} 在甲城。`)

  await check('计划过但没标名的比赛排在标了名的旁边,不再漏掉', async () => {
    const result = await query({ raceOnly: true, limit: 10 })
    assert.deepEqual(result.activities.map(row => row.date), [day(-60), day(-67), day(-200)])
    const [named, planned] = result.activities
    assert.equal(named.raceName, '甲城马拉松')
    assert.equal(named.raceBasis, undefined)
    assert.equal(planned.distanceKm, 21.5) // 同一天的热身不算一场
    assert.match(planned.raceBasis!, /计划里记着这天有比赛：「.*在乙城/)
    assert.match(result.note!, /没名字不等于不是比赛/)
  })
  await check('只是够半马距离的,标明可能是比赛也可能是训练', async () => {
    const long = (await query({ raceOnly: true, limit: 10 })).activities.at(-1)!
    assert.equal(long.raceName, null)
    assert.match(long.raceBasis!, /可能是比赛，也可能是长距离训练/)
  })
  await check('平时查询:计划过的照样提示,普通长距离不提', async () => {
    const all = (await query({ limit: 100 })).activities
    assert.equal(all.length, 6)
    assert.match(all.find(row => row.distanceKm === 21.5)!.raceBasis!, /在乙城/)
    assert.equal(all.find(row => row.date === day(-200))!.raceBasis, undefined)
    assert.equal(all.find(row => row.distanceKm === 48)!.raceBasis, undefined)
  })
  await check('全都标了名字时不多嘴', async () => {
    const result = await query({ raceOnly: true, date: day(-60) })
    assert.equal(result.count, 1)
    assert.equal(result.note, undefined)
  })

  await check('比赛计划和正式目标的日期也算,短比赛一样认', async () => {
    await db.insert(racePlans).values({ id: 'plan-1', name: '丙城十公里', city: '丙城', raceDate: day(-30), status: 'active', evidenceJson: '[]' })
    // 上海早上 7 点还是 UTC 前一天,日期必须按上海算
    await createRaceGoal({ name: '丁城半马', raceDate: new Date(`${day(-200)}T07:00:00+08:00`), distanceMeters: 21097.5, targetType: 'finish' })
    const rows = (await query({ raceOnly: true, limit: 10 })).activities
    assert.match(rows.find(row => row.date === day(-30))!.raceBasis!, /「丙城十公里，丙城」/)
    assert.match(rows.find(row => row.date === day(-200))!.raceBasis!, /「丁城半马」/)
  })
  await check('不是比赛的目标、已经忘掉的记忆都不算依据', async () => {
    const before = (await listPlannedRaceDays()).size
    await addGoalMemory('mem-weight', `用户从 ${day(-90)} 起想减到 65 公斤`)
    await addGoalMemory('mem-gone', `用户计划 ${day(-91)} 参加戊城半马`, 'archived')
    assert.equal((await listPlannedRaceDays()).size, before)
    await addGoalMemory('mem-faded', `用户计划 ${day(-92)} 参加己城半马`, 'decayed')
    assert.equal((await listPlannedRaceDays()).size, before + 1)
  })
  await check('计划日期写坏了不影响查询', async () => {
    await db.insert(racePlans).values({ id: 'plan-bad', name: '坏日期', raceDate: '待定', status: 'needs_confirmation', evidenceJson: '[]' })
    assert.ok((await query({ raceOnly: true, limit: 10 })).count >= 4)
  })

  console.log(`\n${checks} 项全部通过`)
} finally {
  await rm(directory, { recursive: true, force: true })
}
