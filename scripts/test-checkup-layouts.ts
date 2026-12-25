/**
 * 体检报告的版式测试:各种表格要么读全,要么说清哪页没读到,不能悄悄漏。
 * 用法:bun run scripts/test-checkup-layouts.ts
 * 只用临时库,不联网、不调模型。报告都是现造的,见 checkup-fixtures.ts。
 */
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { makePdf, reportA, reportB, reportPair, rows, type Text } from './checkup-fixtures'

const directory = await mkdtemp(path.join(tmpdir(), 'pr-checkup-layout-'))
process.env.DATABASE_URL = `file:${directory}/test.db`
delete process.env.DATABASE_AUTH_TOKEN

const { getActivitiesDb } = await import('../server/lib/db/client')
const { healthCheckups } = await import('../server/lib/db/schema')
const { parseCheckup } = await import('../server/lib/pr/checkup-parse')
const { readPdfLines } = await import('../server/lib/pr/checkup-pdf')
const { judge, valueNumber } = await import('../server/lib/pr/checkup-range')
const { getCheckup, importCheckup, toCheckupView } = await import('../server/lib/pr/checkups')
const { checkupProvider } = await import('../server/lib/pr/providers/checkup')

let checks = 0
async function check(name: string, fn: () => void | Promise<void>) {
  await fn()
  checks++
  console.log(`PASS ${name}`)
}
const read = async (pages: Text[][]) => parseCheckup(await readPdfLines(makePdf(pages)))
const COLUMNS = [60, 180, 260, 340, 450]
const DATA = [
  ['白细胞', '6.1', '', '3.5-9.5', '10^9/L'], ['血红蛋白', '121', '↓', '130-175', 'g/L'],
  ['肌酐', '80', '', '57-97', 'μmol/L'], ['血糖', '7.0', '↑', '3.9-6.1', 'mmol/L'],
]
const table = (head = ['检查项目', '结果', '提示', '参考范围', '单位'], top = 720) => rows(top, 16, COLUMNS, [head, ...DATA])
const flags = (items: Array<{ name: string; flag: string | null }>) => items.filter(item => item.flag).map(item => `${item.name} ${item.flag}`)

try {
  // ── 读全 ──
  await check('左右两栏:两边都读到,序号和上次结果不混进来', async () => {
    const report = parseCheckup(await readPdfLines(reportPair({ second: false })))
    assert.deepEqual(report.items.map(({ section, name, value, unit, range, flag }) => [section, name, value, unit, range, flag]), [
      ['血液检查', '白细胞', '6.1', '10^9/L', '3.5-9.5', null], ['血液检查', '血红蛋白', '121', 'g/L', '130-175', 'low'],
      ['血液检查', '血小板', '210', '10^9/L', '125-350', null],
      ['血液检查', '尿素', '9.8', 'mmol/L', '3.1-8.0', 'high'], ['血液检查', '肌酐', '80', 'μmol/L', '57-97', null],
    ])
    assert.deepEqual(report.unreadPages, [])
  })
  await check('两栏没有序号、内容居中:也分得开', async () => {
    const head = ['项目', '结果', '参考值', '单位']
    const report = await read([[
      ...rows(700, 0, [50, 130, 190, 250, 320, 400, 460, 520], [[...head, ...head]]),
      ...[0, 1, 2].flatMap(row => rows(684 - row * 16, 0, [36, 132, 188, 252, 306, 402, 458, 522], [[`左边第${row}项`, '2.5', '1-3', 'g/L', `右边第${row}项`, '9.5', '4-8', 'mg']])),
    ]])
    assert.deepEqual(report.items.map(item => [item.name, item.value, item.range, item.unit]), [
      ...[0, 1, 2].map(row => [`左边第${row}项`, '2.5', '1-3', 'g/L']), ...[0, 1, 2].map(row => [`右边第${row}项`, '9.5', '4-8', 'mg']),
    ])
    assert.equal(flags(report.items).length, 3, '右边三项都超了')
  })
  await check('表头换个叫法也认', async () => {
    for (const head of [
      ['项目', '检查值', '提示', '参考值', '单位'], ['名称', '结果', '提示', '参考值', '单位'], ['检验名称', '检验结果', '状态', '参考区间', '单位'],
      ['项目名称', '测试结果', '异常提示', '正常参考值', '单位'], ['指标名称', '本次结果', '高低', '正常范围', '单位'], ['检测项目', '检测值', '标志', '参考范围', '单位'],
    ]) {
      const report = await read([table(head)])
      assert.deepEqual([report.items.length, flags(report.items), report.unreadPages], [4, ['血红蛋白 low', '血糖 high'], []], head.join('/'))
    }
  })
  await check('两个数挨在一起时取第一个,不拼成一个新数', () => {
    assert.equal(valueNumber('6.1 5.9'), 6.1)
    assert.equal(valueNumber('< 0.5'), 0.5)
    assert.equal(judge('9.4 1.0', '3.5-9.5', null), null)
  })

  // ── 没读全要说 ──
  await check('有一页表头认不出来:指出是哪页', async () => {
    const report = parseCheckup(await readPdfLines(reportPair()))
    assert.equal(report.items.length, 5)
    assert.deepEqual(report.unreadPages, [2])
  })
  await check('左右两张表各有表头、上下错开:还分不开,但一定提醒,也不把别的行混进项目名', async () => {
    const head = ['项目', '结果', '参考值', '单位']
    const right = [head, ['尿素', '9.8', '3.1-8.0', 'mmol/L'], ['血钾', '6.2', '3.5-5.3', 'mmol/L'], ['血钠', '140', '137-147', 'mmol/L']]
    for (const offset of [16, 21, 30]) {
      const report = await read([[
        ...rows(720, 16, [40, 130, 190, 250], [head, ...DATA.map(([name, value, , range, unit]) => [name, value, range, unit])], 8),
        ...rows(720 - offset, 16, [330, 420, 470, 530], right, 8),
      ]])
      assert.deepEqual(report.unreadPages, [1], `错开 ${offset}`)
      const known = [...DATA, ...right].map(([name]) => name)
      assert.deepEqual(report.items.filter(item => !known.includes(item.name)), [], `错开 ${offset}`)
    }
  })
  await check('参考范围那列没认出来:高低判断不了,也算没读全', async () => {
    const report = await read([table(), rows(720, 16, COLUMNS, [['检查项目', '结果', '提示', '区间', '单位'], ['尿素', '9.8', '', '3.1-8.0', 'mmol/L']])])
    assert.equal(report.items.length, 5)
    assert.deepEqual(report.unreadPages, [2])
  })
  await check('中间有一页没有文字(多半是图片):提醒;封面不算', async () => {
    assert.deepEqual((await read([table(), [], table()])).unreadPages, [2])
    assert.deepEqual((await read([[], table(), table()])).unreadPages, [])
  })

  // ── 别乱报 ──
  await check('读全的报告不提醒', async () => {
    for (const pdf of [reportA(), reportB()]) assert.deepEqual(parseCheckup(await readPdfLines(pdf)).unreadPages, [])
  })
  await check('异常汇总重复列一遍、建议里的数字、分级说明、电话和日期:都不算漏', async () => {
    const report = await read([[
      [60, 760, 10, '异常汇总'], [60, 744, 10, '血糖'], [180, 744, 10, '7.0 ↑'], [260, 744, 10, '3.9-6.1'], [340, 744, 10, 'mmol/L'],
      [60, 728, 10, '建议每天步行 6000 步，心率控制在 120-140，体重保持在 60-70 公斤'],
      [60, 712, 10, '正常高值'], [180, 712, 10, '120-139'], [260, 712, 10, '80-89'],
      [60, 696, 10, '电话'], [180, 696, 10, '010-12345678'], [60, 680, 10, '日期'], [180, 680, 10, '2026-03-08'],
    ], table()])
    assert.equal(report.items.length, 4)
    assert.deepEqual(report.unreadPages, [])
  })

  // ── 卡片和 PR 都知道 ──
  const load = async (checkupId?: string) => (await checkupProvider.load({ message: '', today: '', hasImage: false, checkupId } as never))!.lines.join('\n')
  const query = async (keyword: string) => JSON.parse(await checkupProvider.executeTool!('query_checkup', { keyword }))
  await check('没读全的报告:页面拿得到页码,PR 不说「其他都正常」,查不到也不说「没查」', async () => {
    const saved = await importCheckup(reportPair())
    assert.equal(toCheckupView((await getCheckup(saved.id))!).unread, 'PDF 第 2 页')
    const sent = await load(saved.id)
    assert.match(sent, /读到 5 项，2 项数值超出参考范围/)
    assert.match(sent, /这份没读全：PDF 第 2 页可能有项目没读到。讲的时候告诉他，让他对照原件；别说「其他都正常」/)
    assert(!(await load()).includes('讲的时候告诉他'), '平时聊天不用每次提')
    assert.match((await query('甘油三酯')).note, /可能是没读到,让他翻原件的PDF 第 2 页/)
  })
  await check('以前存的报告没有这个字段:照常打开,不提醒', async () => {
    const db = await getActivitiesDb()
    await db.delete(healthCheckups)
    const { unreadPages: _, ...before } = parseCheckup(await readPdfLines(reportA()))
    await db.insert(healthCheckups).values({ id: 'old', date: before.date, contentJson: JSON.stringify(before) })
    assert.equal(toCheckupView((await getCheckup('old'))!).unread, null)
    assert(!(await load('old')).includes('没读全'))
    assert.match((await query('甲功')).note, /真没有就说这次没查/)
  })

  console.log(`\n${checks} 项通过`)
} finally {
  await rm(directory, { recursive: true, force: true })
}
process.exit(0)
