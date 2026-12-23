import type { RaceWebDocument } from './race-web'

export const RACE_FIELDS = {
  officialName: '官方名称', raceDate: '官方日期', route: '比赛路线', start: '起点', finish: '终点',
  elevation: '海拔范围', elevationGain: '累计爬升', hills: '主要坡段', aidStations: '补给站', cutoff: '关门时间',
} as const
export type RaceFieldKey = keyof typeof RACE_FIELDS
export type ResearchStatus = 'verified' | 'unverified' | 'pending' | 'unavailable' | 'conflict'
export interface RaceResearchField {
  status: ResearchStatus
  value: string | null
  sourceIndexes: number[]
  quotes: string[]
}
export interface RaceResearch {
  status: 'partial' | 'verified' | 'unavailable' | 'failed' | 'pending'
  checkedAt: string
  query: string
  /** 用哪个搜索源查的;换了更好的源,之前的「没找到」就不算数。 */
  engine?: string
  reason: string | null
  fields: Record<RaceFieldKey, RaceResearchField>
  sources: Array<Omit<RaceWebDocument, 'text'> & { eventYear: number | null; eventQuote: string | null }>
}

export function emptyRaceResearch(reason: string, status: RaceResearch['status'] = 'unavailable'): RaceResearch {
  const fields = {} as RaceResearch['fields']
  for (const key of Object.keys(RACE_FIELDS) as RaceFieldKey[]) fields[key] = { status: 'unavailable', value: null, sourceIndexes: [], quotes: [] }
  return {
    status, reason, checkedAt: new Date().toISOString(), query: '', sources: [],
    fields,
  }
}
