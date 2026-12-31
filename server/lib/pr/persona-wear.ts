/**
 * 他的打扮:自己说过穿什么鞋、什么衣服、什么发型、戴不戴眼镜,数字分身照着画。
 *
 * 只记他亲口说的,一直算数,直到他改口;没说过的那几样分身按季节来(见 persona-look.ts)。
 * 品牌和图案画不出来,原话留在 name 里,聊天时用得上。
 */
import { inArray } from 'drizzle-orm'

import { getActivitiesDb } from '@/lib/db/client'
import { personaWear } from '@/lib/db/schema'

export const WEAR_PARTS = ['top', 'bottom', 'shoes', 'hair', 'glasses'] as const
export type WearPart = (typeof WEAR_PARTS)[number]

/** 分身画得出来的款式,和它们怎么称呼。改这里要同时改 runPaceFlow-admin 的 figure/wardrobe.ts。 */
export const WEAR_KINDS = {
  top: { tee: '短袖', long: '长袖', jacket: '外套' },
  bottom: { shorts: '短裤', tights: '紧身长裤', pants: '长裤' },
  shoes: {},
  hair: { fringe: '厚刘海', buzz: '寸头', parted: '偏分', long: '中长发', curly: '卷发' },
  glasses: { on: '戴眼镜', off: '不戴眼镜' },
} as const satisfies Record<WearPart, Record<string, string>>

/** 一样东西。都可以缺:只说了颜色、没说款式也行。 */
export interface WearItem {
  kind?: string
  /** #rrggbb */
  color?: string
  /** 颜色怎么叫,如「红色」 */
  colorName?: string
  /** 他怎么叫这件东西,如「飞马 41」「牛仔裤」;不带颜色 */
  name?: string
}
export type Wear = Partial<Record<WearPart, WearItem>>

/** 给渲染端的那一份:只有款式和颜色。 */
export interface LookWear {
  top?: { kind?: string; color?: string }
  bottom?: { kind?: string; color?: string }
  shoes?: { color?: string }
  hair?: { kind?: string; color?: string }
  glasses?: boolean
}

const FALLBACK_NAME: Record<WearPart, string> = { top: '上衣', bottom: '裤子', shoes: '鞋', hair: '头发', glasses: '眼镜' }

/** 念出来的说法:「红色飞马 41」「寸头」「不戴眼镜」。 */
export function wearText(part: WearPart, { kind, colorName, name }: WearItem): string {
  const kinds: Record<string, string> = WEAR_KINDS[part]
  return `${colorName ?? ''}${name ?? (kind && kinds[kind]) ?? FALLBACK_NAME[part]}`
}

/**
 * 新说的和以前说的怎么合。
 * Reason: 「换成蓝色的」说的还是原来那件,款式要留着;「今天穿外套」是换了一件,旧颜色就不能留。
 * 头发例外:剪短了,染的颜色还在。
 */
export function mergeWear(part: WearPart, before: WearItem | undefined, next: WearItem): WearItem {
  const changed = (next.kind && next.kind !== before?.kind) || (next.name && next.name !== before?.name)
  const kept: WearItem = !before ? {} : !changed ? before : part === 'hair' ? { color: before.color, colorName: before.colorName } : {}
  const recolored = next.color || next.colorName
  return {
    kind: next.kind ?? (next.name && part === 'hair' ? before?.kind : kept.kind),
    color: recolored ? next.color : kept.color,
    colorName: recolored ? next.colorName : kept.colorName,
    // 以前那件有颜色、这次说了新颜色又没说名字:多半换了一件,旧名字不能硬套上去
    name: next.name ?? (recolored && before?.color ? undefined : kept.name),
  }
}

export async function listWear(): Promise<Wear> {
  const db = await getActivitiesDb()
  const rows = await db.select().from(personaWear)
  return Object.fromEntries(rows.map(({ part, itemJson }) => [part, JSON.parse(itemJson) as WearItem]))
}

/** 存下这次说的几样;back 是要恢复成按季节来的几样。返回存完以后的全部。 */
export async function saveWear(changes: Wear, back: WearPart[] = []): Promise<Wear> {
  const db = await getActivitiesDb()
  return db.transaction(async tx => {
    if (back.length) await tx.delete(personaWear).where(inArray(personaWear.part, back))
    const rows = await tx.select().from(personaWear)
    const now = Object.fromEntries(rows.map(({ part, itemJson }) => [part, JSON.parse(itemJson) as WearItem])) as Wear
    for (const [part, item] of Object.entries(changes) as Array<[WearPart, WearItem]>) {
      now[part] = mergeWear(part, now[part], item)
      const values = { itemJson: JSON.stringify(now[part]), updatedAt: new Date() }
      await tx.insert(personaWear).values({ part, ...values }).onConflictDoUpdate({ target: personaWear.part, set: values })
    }
    return now
  })
}

/** 渲染端要的那一份;一样都没有就不给。 */
export function lookWear(wear: Wear): LookWear | undefined {
  const pick = ({ kind, color }: WearItem = {}) => (kind || color ? { ...(kind ? { kind } : {}), ...(color ? { color } : {}) } : undefined)
  const [top, bottom, hair] = [pick(wear.top), pick(wear.bottom), pick(wear.hair)]
  const out: LookWear = {
    ...(top ? { top } : {}), ...(bottom ? { bottom } : {}), ...(hair ? { hair } : {}),
    ...(wear.shoes?.color ? { shoes: { color: wear.shoes.color } } : {}),
    ...(wear.glasses?.kind ? { glasses: wear.glasses.kind !== 'off' } : {}),
  }
  return Object.keys(out).length ? out : undefined
}

/** 画得出来才算「照他说的画」:只说了「新鞋」没说颜色,分身上看不出变化。 */
export const isDrawn = (part: WearPart, item: WearItem | undefined) => Boolean(part === 'shoes' ? item?.color : item?.kind || item?.color)
