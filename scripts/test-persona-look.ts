/**
 * 数字分身样子的测试:数据变了,样子是不是跟着变、理由说得对不对。
 * 用法:bun run scripts/test-persona-look.ts
 * 临时库、编的数据,不联网。
 */
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

const directory = await mkdtemp(path.join(tmpdir(), 'pr-persona-look-'))
for (const key of Object.keys(process.env)) if (/^(ANTHROPIC|OPENAI|PR_|RUNPACEFLOW)/.test(key)) delete process.env[key]
Object.assign(process.env, { DATABASE_URL: `file:${directory}/test.db`, PR_PERSONA_LLM: 'off', ADMIN_SESSION_SECRET: 'test-only' })
delete process.env.DATABASE_AUTH_TOKEN

const { buildLooks } = await import('../server/lib/pr/persona-look')
const { getPersonaState, projectPersona } = await import('../server/lib/pr/persona')
const { getActivitiesDb } = await import('../server/lib/db/client')
const { activities, healthCheckups, personaState, racePlans } = await import('../server/lib/db/schema')
const { createSessionToken, SESSION_COOKIE_NAME } = await import('../server/lib/auth')
const { default: personaRoutes } = await import('../server/routes/persona')
const { shanghaiDate, shiftDate } = await import('../server/lib/pr/shanghai-time')
type Inputs = Parameters<typeof buildLooks>[0]

let checks = 0
async function check(name: string, fn: () => void | Promise<void>) {
  await fn()
  checks++
  console.log(`PASS ${name}`)
}

const TODAY = '2026-12-20'
const act = (date: string, type = 'running', hours = 1, distanceKm = 10, raceName: string | null = null) => ({ date, type, seconds: hours * 3600, distanceKm, raceName })
const looks = (extra: Partial<Inputs> = {}) =>
  buildLooks({ today: TODAY, activities: [], bodies: [], plannedRaces: new Map(), nextRace: null, recovery: 'unknown', ...extra })
const whyOf = (look: { why: Array<{ part: string; text: string }> }, part: string) => look.why.find(item => item.part === part)?.text

try {
  await check('什么数据都没有:坐着、标准身材,不报错也不瞎编', () => {
    const { now, past } = looks()
    assert.equal(now.pose, 'rest')
    assert.equal(now.girth, 0)
    assert.equal(now.tone, 0)
    assert.equal(now.bib, null)
    assert.deepEqual(past, [])
    assert.equal(whyOf(now, '腿部线条'), undefined)
  })
  await check('动作跟着最近一次运动走', () => {
    const pose = (date: string, type?: string) => looks({ activities: [act(date, type)] }).now.pose
    assert.equal(pose('2026-12-20'), 'run')
    assert.equal(pose('2026-12-17', 'cycling'), 'ride')
    assert.equal(pose('2026-12-16'), 'stand')
    assert.equal(pose('2026-12-06'), 'rest')
    assert.equal(pose('2026-12-19', 'hiking'), 'stand')
  })
  await check('昨晚没恢复好:刚跑过也没精神', () => {
    const { now } = looks({ activities: [act(TODAY)], recovery: 'poor' })
    assert.equal(now.pose, 'tired')
    assert.equal(now.mood, 'tired')
  })
  await check('腿部线条按最近 4 周和一年里最多的时候比', () => {
    const { now, past } = looks({ activities: [act('2026-05-02', 'cycling', 10, 200), act('2026-12-10', 'running', 2)] })
    assert.equal(now.tone, 0.2)
    assert.equal(past[0].look.tone, 1)
    assert.match(whyOf(now, '腿部线条')!, /2 小时，最多的时候有 10 小时/)
  })
  await check('身材只认量过、说过的;往月用那时候量的', () => {
    const bodies = [{ date: '2026-11-01', heightCm: 170, weightKg: 80, source: '体检报告' }, { date: '2026-02-01', heightCm: 170, weightKg: 56, source: '体检报告' }]
    const { now, past } = looks({ bodies, activities: [act('2026-03-03'), act('2026-11-30')] })
    assert(now.girth > 0.9)
    assert(past[0].look.girth < 0)
    assert.equal(past[1].look.girth, now.girth)
    // 最早一次体检之前的月份:用最早那次
    assert.equal(looks({ bodies: [bodies[0]], activities: [act('2026-03-03')] }).past[0].look.girth, now.girth)
  })
  await check('衣服跟季节,动作看那个月花时间最多的', () => {
    const { past } = looks({ activities: [act('2026-01-05'), act('2026-07-05', 'running', 1), act('2026-07-09', 'cycling', 3, 60), act('2026-10-05')] })
    assert.deepEqual(past.map(({ month, look }) => [month, look.pose, look.outfit]), [['2026-01', 'run', 'winter'], ['2026-07', 'ride', 'summer'], ['2026-10', 'run', 'mild']])
    assert.equal(whyOf(past[1].look, '动作'), '跑了 1 次、10 公里，骑了 1 次、60 公里')
  })
  await check('只列最近一年的月份,这个月不重复列', () => {
    const { past } = looks({ activities: [act('2025-11-30'), act('2025-12-02'), act('2026-12-01')] })
    assert.deepEqual(past.map(({ month }) => month), ['2025-12'])
  })
  await check('奖牌:标了赛事名的、计划里记着的都算,热身不算;一年前的也算', () => {
    const { now } = looks({
      activities: [act('2024-03-01', 'running', 2, 21, '甲城半马'), act('2026-10-10', 'running', 0.3, 3), act('2026-10-10', 'running', 2, 21), act('2026-11-01', 'running', 3, 30)],
      plannedRaces: new Map([['2026-10-10', ['乙城半马']]]),
    })
    assert.equal(now.medals, 2)
  })
  await check('号码布:有日期给倒计时,没日期照实说', () => {
    assert.equal(looks({ nextRace: { name: '丙城半马', date: '2026-12-30', distanceKm: 21.1 } }).now.bib?.daysLeft, 10)
    const { now } = looks({ nextRace: { name: '丙城半马', date: null, distanceKm: 21.1 } })
    assert.equal(now.bib?.daysLeft, null)
    assert.match(whyOf(now, '号码布')!, /日期还没定/)
  })

  const db = await getActivitiesDb()
  await check('接到库里:体检、计划、运动都用上了', async () => {
    const start = new Date(`${shanghaiDate()}T00:10:00+08:00`)
    await db.insert(activities).values({ id: 'a', title: '骑行', type: 'cycling', source: 'test', sourceId: 'a', startTime: start, endTime: start, duration: 3600, distance: 20_000 })
    const item = (name: string, value: string) => ({ section: '一般检查', name, abbr: null, value, unit: null, range: null, flag: null })
    await db.insert(healthCheckups).values({ id: 'c', date: '2026-01-01', contentJson: JSON.stringify({ date: '2026-01-01', items: [item('身高', '170'), item('体重', '75')], findings: [], conclusions: [] }) })
    await db.insert(racePlans).values({ id: 'p', name: '丁城半马', raceDate: shiftDate(shanghaiDate(), 40), distanceMeters: 21097.5, status: 'needs_confirmation', evidenceJson: '[]' })
    await projectPersona()
    const { look } = (await getPersonaState())!.renderManifest
    assert.equal(look.pose, 'ride')
    assert(look.girth > 0.5)
    assert.deepEqual(look.bib, { name: '丁城半马', distanceKm: 21.1, daysLeft: 40 })
    assert.equal((await projectPersona()).updated, false, '没变化就不重算')
  })
  await check('库里是旧版本的投影:打开页面时自动换成新的', async () => {
    await db.update(personaState).set({ payloadJson: JSON.stringify({ builderVersion: 'persona-v1', traits: [], renderManifest: { user: {}, tags: [] } }) })
    assert.equal((await personaRoutes.request('/')).status, 401)
    const response = await personaRoutes.request('/', { headers: { Cookie: `${SESSION_COOKIE_NAME}=${createSessionToken()}` } })
    assert.equal((await response.json() as { persona: { renderManifest: { look: { pose: string } } } }).persona.renderManifest.look.pose, 'ride')
  })
  console.log(`\n${checks} 项通过`)
} finally {
  await rm(directory, { recursive: true, force: true })
}
process.exit(0)
