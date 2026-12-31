/**
 * 换装的测试:他说了什么、存成什么、分身上画成什么。
 * 用法:bun run scripts/test-persona-wear.ts
 * 临时库、编的数据,不联网。
 */
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

const directory = await mkdtemp(path.join(tmpdir(), 'pr-persona-wear-'))
for (const key of Object.keys(process.env)) if (/^(ANTHROPIC|OPENAI|PR_|RUNPACEFLOW)/.test(key)) delete process.env[key]
Object.assign(process.env, { DATABASE_URL: `file:${directory}/test.db`, PR_PERSONA_LLM: 'off', ADMIN_SESSION_SECRET: 'test-only' })
delete process.env.DATABASE_AUTH_TOKEN

const { buildLooks } = await import('../server/lib/pr/persona-look')
const { getPersonaState } = await import('../server/lib/pr/persona')
const { listWear, lookWear, mergeWear, wearText } = await import('../server/lib/pr/persona-wear')
const { executeProviderTool, loadContextBlocks, providerTools } = await import('../server/lib/pr/providers/registry')
type Inputs = Parameters<typeof buildLooks>[0]

let checks = 0
async function check(name: string, fn: () => void | Promise<void>) {
  await fn()
  checks++
  console.log(`PASS ${name}`)
}
const looks = (extra: Partial<Inputs> = {}) =>
  buildLooks({ today: '2026-12-20', activities: [{ date: '2026-10-05', type: 'running', seconds: 3600, distanceKm: 10, raceName: null }], bodies: [], plannedRaces: new Map(), nextRace: null, recovery: 'unknown', ...extra })
const whyOf = (look: { why: Array<{ part: string; text: string }> }, part: string) => look.why.find(item => item.part === part)?.text
const say = async (input: unknown) => JSON.parse(await executeProviderTool('update_look', input)) as { now?: string[]; error?: string; notVisible?: string; note?: string }
const drawn = async () => (await getPersonaState())?.renderManifest.look
const block = async () => (await loadContextBlocks({ message: '', today: '2026-12-20', hasImage: false })).blocks.find(({ key }) => key === 'wardrobe')

try {
  await check('没说过打扮:样子和理由跟以前一样,聊天背景里也不多一块', async () => {
    const { now } = looks()
    assert.equal(now.wear, undefined)
    assert.equal(whyOf(now, '衣服'), '12 月，穿外套长裤')
    assert.equal(whyOf(now, '鞋'), undefined)
    assert.equal(await block(), undefined)
  })
  await check('说了哪样就只改哪样,没说的还按季节,往月不动', () => {
    const { now, past } = looks({ wear: { bottom: { kind: 'pants', color: '#3b5b8c', colorName: '蓝色', name: '牛仔裤' }, shoes: { color: '#e02424', colorName: '红色' } } })
    assert.deepEqual(now.wear, { bottom: { kind: 'pants', color: '#3b5b8c' }, shoes: { color: '#e02424' } })
    assert.equal(now.outfit, 'winter')
    assert.equal(whyOf(now, '衣服'), '你说过穿蓝色牛仔裤，上衣按 12 月的季节')
    assert.equal(whyOf(now, '鞋'), '你说过穿红色鞋')
    assert.equal(past.length, 1)
    assert.equal(past[0].look.wear, undefined)
  })
  await check('只改颜色:款式留着,旧名字不硬套', () => {
    const before = { kind: 'tee', color: '#ff0000', colorName: '红色', name: '赛事服' }
    assert.deepEqual(mergeWear('top', before, { color: '#ffffff', colorName: '白色' }), { kind: 'tee', color: '#ffffff', colorName: '白色', name: undefined })
  })
  await check('先说牌子、后说颜色:两样都留着', () => {
    const merged = mergeWear('shoes', { name: '飞马 41' }, { color: '#e02424', colorName: '红色' })
    assert.equal(wearText('shoes', merged), '红色飞马 41')
  })
  await check('换了款式:旧颜色不留;头发例外,剪短了颜色还在', () => {
    assert.equal(mergeWear('top', { kind: 'tee', color: '#ff0000', colorName: '红色' }, { kind: 'jacket' }).color, undefined)
    const hair = mergeWear('hair', { kind: 'long', color: '#6b4226', colorName: '棕色' }, { kind: 'buzz' })
    assert.equal(wearText('hair', hair), '棕色寸头')
    assert.equal(mergeWear('hair', { kind: 'buzz' }, { color: '#9a9a9a', colorName: '灰色' }).kind, 'buzz')
  })
  await check('不戴眼镜也算说过;画不出变化的不写进样子', () => {
    assert.deepEqual(lookWear({ glasses: { kind: 'off' } }), { glasses: false })
    assert.equal(lookWear({ shoes: { name: '新跑鞋' } }), undefined)
    assert.equal(whyOf(looks({ wear: { shoes: { name: '新跑鞋' } } }).now, '鞋'), undefined)
  })
  await check('工具在清单里,参数能直接给模型', async () => {
    const tool = (await providerTools()).find(({ name }) => name === 'update_look')
    assert.ok(tool)
    assert.ok(JSON.stringify(tool.inputSchema).includes('buzz'))
  })
  await check('说一句就换:存下来、分身马上重算、背景里记着', async () => {
    const result = await say({ shoes: { color: '#E02424', color_name: '红色', name: '飞马 41' }, hair: { kind: 'buzz' }, glasses: false })
    assert.deepEqual(result.now, ['红色飞马 41', '寸头', '不戴眼镜'])
    const look = await drawn()
    assert.deepEqual(look?.wear, { hair: { kind: 'buzz' }, shoes: { color: '#e02424' }, glasses: false })
    assert.equal(whyOf(look!, '发型'), '你说过是寸头')
    assert.equal(whyOf(look!, '眼镜'), '你说过不戴眼镜')
    assert.ok((await block())?.lines[0].includes('红色飞马 41、寸头、不戴眼镜'))
  })
  await check('只说新鞋没说颜色:提醒问一句', async () => {
    const result = await say({ back_to_default: ['shoes'] })
    assert.deepEqual(result.now, ['寸头', '不戴眼镜'])
    assert.ok((await say({ shoes: { name: '新跑鞋' } })).notVisible?.includes('没说颜色'))
  })
  await check('恢复原样:一样都不剩就回到按季节', async () => {
    await say({ back_to_default: ['top', 'bottom', 'shoes', 'hair', 'glasses'] })
    assert.deepEqual(await listWear(), {})
    assert.equal((await drawn())?.wear, undefined)
    assert.equal(await block(), undefined)
  })
  await check('同一句里又恢复又新说:以新说的为准', async () => {
    assert.deepEqual((await say({ back_to_default: ['top'], top: { kind: 'tee', color: '#ffffff', color_name: '白色' } })).now, ['白色短袖'])
  })
  await check('参数不对:说清哪里不对,什么都不存', async () => {
    const before = await listWear()
    assert.ok((await say({ shoes: { color: 'red' } })).error?.includes('#rrggbb'))
    assert.ok((await say({ hair: { kind: 'mohawk' } })).error)
    assert.ok((await say({})).error)
    assert.deepEqual(await listWear(), before)
  })
  console.log(`\n全部通过:${checks} 项`)
} finally {
  await rm(directory, { recursive: true, force: true })
}
