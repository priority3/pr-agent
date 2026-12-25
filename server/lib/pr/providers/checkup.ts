import { countEntries, getCheckup, itemLine, listCheckups, outOfRange, sameItem, seriousItems, unreadText, type Checkup } from '../checkups'
import { shanghaiDate } from '../shanghai-time'

import type { ContextProvider } from './types'

/** 编排层拿它检查回复:超得多的项有没有讲到、有没有劝他去看医生。 */
export interface CheckupBlockData {
  /** 他这条消息就是来发报告的。 */
  justSent: boolean
  serious: string[]
}

const dateText = (checkup: Checkup) => checkup.date ?? '日期没读到'

function ageText(date: string | null): string {
  if (!date) return ''
  const days = Math.round((Date.parse(shanghaiDate()) - Date.parse(date)) / 86_400_000)
  if (days < 0) return ''
  return days < 60 ? `（${days} 天前）` : `（约 ${Math.round(days / 30)} 个月前）`
}

/** 同一项上一次是多少,看得出在变好还是变差。 */
function previousText(name: Checkup['items'][number], older: Checkup[]): string {
  for (const checkup of older) {
    const match = checkup.items.find(item => sameItem(item, name))
    if (match) return `（上次 ${dateText(checkup)}：${match.value}）`
  }
  return ''
}

/**
 * 体检结果:常驻的只有超出范围的几项和医生列的结论,其余用 query_checkup 查。
 * Reason: 聊跑步、补水、备赛时要能想起来「尿酸高」,不能等他自己提;但 80 多项全塞进去太占地方。
 */
export const checkupProvider: ContextProvider = {
  key: 'checkup',
  priority: 45,
  load: async ({ checkupId }) => {
    const all = await listCheckups()
    const sent = checkupId ? await getCheckup(checkupId) : null
    const current = sent ?? all[0]
    if (!current) {
      return {
        key: 'checkup',
        title: '# 体检报告',
        lines: ['- 还没有。他想聊体检时，让他点输入框左边的「＋」选「体检报告」，把 PDF 传上来；他不提就别提'],
      }
    }
    const older = all.filter(checkup => checkup.id !== current.id && (checkup.date ?? '') < (current.date ?? ''))
    const off = outOfRange(current)
    const unread = unreadText(current)
    return {
      key: 'checkup',
      title: '# 体检报告',
      lines: [
        `- ${sent ? '他这条消息发来的' : '最近一次'}：${dateText(current)}${ageText(current.date)}，${unread ? '读到' : '共'} ${countEntries(current)} 项，${off.length ? `${off.length} 项数值超出参考范围` : '数值都在参考范围内'}`,
        ...off.map(item => `- ${itemLine(item)}${previousText(item, older)}`),
        ...(current.conclusions.length ? [`- 医生列出的：${current.conclusions.join('；')}`] : []),
        ...(unread ? [`- 这份没读全：${unread}可能有项目没读到。${sent ? '讲的时候告诉他，让他对照原件；' : ''}别说「其他都正常」`] : []),
        sent
          ? '- 他想听你讲讲这份：先说最该在意的那项，再说跟跑步、备赛有关的，正常的一句带过，别逐项念。超得多的要劝他去医院看，说清挂什么科'
          : '- 聊到训练强度、补水、饮食、备赛而且真有关系时才带上，说过就别每次重复；不相关就别提',
        '- 只转述结果，不说「你得了什么病」，不说吃什么药；没列出来的项用 query_checkup 查',
      ],
      data: { justSent: Boolean(sent), serious: seriousItems(current) } satisfies CheckupBlockData,
    }
  },
  tools: [{
    name: 'query_checkup',
    description: '查他体检报告里的具体项目(血常规、肝肾功能、血脂、尿检、心电图、彩超等),包括正常的;有多份时能看到历次变化。背景里只有超出范围的几项,问到别的就用它。',
    inputSchema: {
      type: 'object',
      properties: {
        keyword: { type: 'string', description: '项目名、缩写或科室,如「胆固醇」「ALT」「彩超」;省略 = 最近一份的全部项目' },
      },
    },
  }],
  executeTool: async (_name, rawInput) => {
    const raw = (rawInput as { keyword?: unknown } | null)?.keyword
    const keyword = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
    const all = await listCheckups()
    if (!all.length) return JSON.stringify({ reports: [], note: '还没有体检报告,可以让他点输入框左边的「＋」传 PDF' })

    const pick = (checkup: Checkup, match: (text: string) => boolean) => ({
      date: checkup.date,
      items: checkup.items.filter(item => match(`${item.section} ${item.name} ${item.abbr ?? ''}`)).map(itemLine),
      findings: checkup.findings.filter(note => match(`${note.section} ${note.name} ${note.text}`)).map(note => `${note.section}·${note.name}：${note.text}`),
    })
    if (keyword) {
      const reports = all.map(checkup => pick(checkup, text => text.toLowerCase().includes(keyword)))
        .filter(report => report.items.length || report.findings.length)
      if (reports.length) return JSON.stringify({ reports })
    }
    // 他问「肝功能」,报告里写的是「丙氨酸氨基转移酶」:对不上名字就给全部,让模型自己挑
    const unread = unreadText(all[0])
    const absent = unread ? `没找到就说可能是没读到,让他翻原件的${unread}` : '真没有就说这次没查'
    return JSON.stringify({
      reports: [{ ...pick(all[0], () => true), conclusions: all[0].conclusions }],
      ...(keyword ? { note: `没有直接叫「${keyword}」的项目,这是最近一份的全部项目,从里面找相关的;${absent}` } : {}),
    })
  },
}
