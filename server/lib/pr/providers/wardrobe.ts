import { z } from 'zod'

import { projectPersona } from '../persona'
import { isDrawn, listWear, saveWear, WEAR_KINDS, WEAR_PARTS, wearText, type Wear, type WearItem, type WearPart } from '../persona-wear'

import type { ContextProvider } from './types'

const color = z.string().regex(/^#[0-9a-f]{6}$/i).transform(value => value.toLowerCase())
const words = z.string().trim().min(1).max(24)
const keysOf = <T extends Record<string, string>>(kinds: T) => Object.keys(kinds) as [keyof T & string, ...Array<keyof T & string>]
const paint = { color: color.optional(), color_name: words.optional(), name: words.optional() }

const inputSchema = z.object({
  shoes: z.object(paint).optional(),
  top: z.object({ ...paint, kind: z.enum(keysOf(WEAR_KINDS.top)).optional() }).optional(),
  bottom: z.object({ ...paint, kind: z.enum(keysOf(WEAR_KINDS.bottom)).optional() }).optional(),
  hair: z.object({ ...paint, kind: z.enum(keysOf(WEAR_KINDS.hair)).optional() }).optional(),
  glasses: z.boolean().optional(),
  back_to_default: z.array(z.enum(WEAR_PARTS)).optional(),
})

const paintProperties = {
  color: { type: 'string', description: '颜色,写成 #rrggbb;他没说颜色就别传,不要猜' },
  color_name: { type: 'string', description: '他说的颜色,如「红色」「藏青」' },
  name: { type: 'string', description: '他怎么叫这件,如「飞马 41」「牛仔裤」「锡纸烫」;不带颜色,没说就省略' },
}
const kindsText = (kinds: Record<string, string>) => Object.entries(kinds).map(([kind, label]) => `${kind}=${label}`).join(' ')
const itemSchema = (description: string, kinds?: Record<string, string>) => ({
  type: 'object',
  description,
  properties: { ...(kinds ? { kind: { type: 'string', enum: Object.keys(kinds), description: `最接近的款式:${kindsText(kinds)}` } } : {}), ...paintProperties },
})

const describe = (wear: Wear) => WEAR_PARTS.flatMap(part => (wear[part] ? [wearText(part, wear[part])] : []))

/** 他说自己穿什么、换了什么发型,数字分身就照着换。 */
export const wardrobeProvider: ContextProvider = {
  key: 'wardrobe',
  priority: 90,
  load: async () => {
    const worn = describe(await listWear())
    return worn.length
      ? { key: 'wardrobe', title: '# 他现在的打扮', lines: [`- 他说过的：${worn.join('、')}（数字分身照着画）。聊到才提；他说换了就用 update_look 更新`] }
      : null
  },
  tools: [{
    name: 'update_look',
    description:
      '给他的数字分身换装。他说起自己现在穿的鞋、上衣、裤子,换了发型、染了头发,戴不戴眼镜,或发来照片说这是他的新鞋新衣服时就用,不用先问他要不要换;只传他说到的那几样,每样以最新说的为准。别人的穿着、打算买还没买的、只是问穿什么好,都不要用。他说「恢复原样/按季节来」就把那几样放进 back_to_default。',
    inputSchema: {
      type: 'object',
      properties: {
        shoes: itemSchema('鞋'),
        top: itemSchema('上衣。卫衣、毛衣算 long,风衣、羽绒服、冲锋衣算 jacket,背心算 tee', WEAR_KINDS.top),
        bottom: itemSchema('裤子。牛仔裤、运动长裤算 pants,压缩裤算 tights', WEAR_KINDS.bottom),
        hair: itemSchema('头发', WEAR_KINDS.hair),
        glasses: { type: 'boolean', description: '现在戴不戴眼镜;没提就省略' },
        back_to_default: { type: 'array', items: { type: 'string', enum: [...WEAR_PARTS] }, description: '不再按他说的画、恢复原样的几样' },
      },
    },
  }],
  executeTool: async (_name, rawInput) => {
    const parsed = inputSchema.safeParse(rawInput ?? {})
    if (!parsed.success) {
      return JSON.stringify({ error: `参数无效:${parsed.error.issues.map(issue => `${issue.path.join('.')} ${issue.message}`).join(';')}。颜色要写成 #rrggbb,款式只能用列出来的` })
    }
    const { glasses, back_to_default: back = [], ...items } = parsed.data
    const changes: Wear = {}
    for (const [part, item] of Object.entries(items) as Array<[WearPart, (WearItem & { color_name?: string }) | undefined]>) {
      if (!item || !(item.kind || item.color || item.color_name || item.name)) continue
      changes[part] = { kind: item.kind, color: item.color, colorName: item.color_name, name: item.name }
    }
    if (glasses !== undefined) changes.glasses = { kind: glasses ? 'on' : 'off' }
    const touched = Object.keys(changes) as WearPart[]
    if (!touched.length && !back.length) return JSON.stringify({ error: '没有要改的:至少传一样' })

    const wear = await saveWear(changes, back.filter(part => !touched.includes(part)))
    try {
      await projectPersona()
    } catch (error) {
      console.warn('[wardrobe] 分身没更新成:', (error as Error).message)
      return JSON.stringify({ saved: describe(wear), note: '记下了,但分身这次没更新成;告诉他过会儿在后台「数字分身」点「现在更新」' })
    }
    const unseen = touched.filter(part => !isDrawn(part, wear[part]))
    return JSON.stringify({
      now: describe(wear),
      ...(back.length ? { backToDefault: back } : {}),
      ...(unseen.length ? { notVisible: `${unseen.map(part => wearText(part, wear[part] ?? {})).join('、')}:没说颜色,分身上看不出变化,可以问一句是什么颜色` } : {}),
      note: '分身已经换好,他打开后台「数字分身」就能看到。一句话带过;只画得出款式和颜色,牌子、图案画不出来,他特意提到才说明',
    })
  },
}
