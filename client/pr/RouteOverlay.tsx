import { useMemo } from 'react'

import { toggleMarks, useMarksShown } from './mark-mode'
import { kilometerMarks, sliceLine, type RouteSegment } from './route-segments'
import { toPath, type XY } from './route-view'

interface Props {
  /** 已经投成像素的路线,和 along 一一对应。 */
  pixels: XY[]
  along: number[]
  segments: RouteSegment[]
  /** 选中的那段;有选中时其余的淡下去。 */
  active: RouteSegment | null
  width: number
  height: number
  label: string
}

/** 盖在底图上的路线、公里标和起终点。聊天里的小图和全屏共用,画法才一致;底图没加载出来也看得到。 */
export default function RouteOverlay({ pixels, along, segments, active, width, height, label }: Props) {
  const path = useMemo(() => toPath(pixels), [pixels])
  const marksShown = useMarksShown()
  const marks = useMemo(() => (marksShown ? kilometerMarks(pixels, along, segments, width, height) : []), [marksShown, pixels, along, segments, width, height])
  const picked = useMemo(() => (active ? toPath(sliceLine(pixels, along, active.from, active.to)) : null), [pixels, along, active])
  const start = pixels[0]
  const end = pixels[pixels.length - 1]

  return (
    <svg className="pointer-events-none absolute inset-0" width={width} height={height} role="img" aria-label={label}>
      <g fill="none" strokeLinecap="round" strokeLinejoin="round">
        {/* 淡化放在整组上:两层线各自变淡的话,交叠处会透出颜色更深的一条 */}
        <g opacity={picked ? 0.35 : 1} style={{ transition: 'opacity .18s' }}>
          <path d={path} stroke="var(--pr-accent-ink)" strokeWidth={6} />
          <path d={path} stroke="var(--pr-accent)" strokeWidth={3} />
        </g>
        {picked && (
          <>
            <path d={picked} stroke="var(--pr-accent-ink)" strokeWidth={10} />
            <path d={picked} stroke="var(--pr-accent)" strokeWidth={6} />
          </>
        )}
      </g>
      {marks.map(({ kilometer, at: [x, y] }) => (
        <g key={kilometer} transform={`translate(${x} ${y})`}>
          <circle r={8.5} fill="#111114" stroke="#fff" strokeWidth={1.5} />
          <text textAnchor="middle" dy="3.2" fontSize={9} fontWeight={600} fill="#fff">{kilometer}</text>
        </g>
      ))}
      {/* 绕圈跑时起终点会叠在一起:终点画大一点垫在下面,两个都认得出 */}
      <circle cx={end[0]} cy={end[1]} r={7} fill="#111114" stroke="#fff" strokeWidth={2} />
      <circle cx={start[0]} cy={start[1]} r={4} fill="#fff" stroke="#111114" strokeWidth={2} />
    </svg>
  )
}

/** 隐藏 / 显示公里数字。隐藏时图标划一道,看得出现在是关着的。 */
export function MarksButton() {
  const shown = useMarksShown()
  return (
    <button
      type="button"
      className="pr-map-btn pr-tap"
      aria-label={shown ? '隐藏公里数字' : '显示公里数字'}
      title={shown ? '隐藏公里数字' : '显示公里数字'}
      onClick={event => {
        event.stopPropagation()
        toggleMarks()
      }}
    >
      <svg width={24} height={20} viewBox="0 0 24 20" aria-hidden="true">
        <text x={12} y={14} textAnchor="middle" fontSize={11} fontWeight={600} fill="currentColor" opacity={shown ? 1 : 0.5}>123</text>
        {!shown && <path d="M3 17 21 3" stroke="currentColor" strokeWidth={1.6} strokeLinecap="round" />}
      </svg>
    </button>
  )
}

/** 地图数据的许可要求署名可见。 */
export function MapCredit({ note }: { note: string }) {
  return (
    <div className="absolute bottom-1 right-1.5 text-[9px]" style={{ color: 'var(--pr-text-2)' }} onClick={event => event.stopPropagation()}>
      {note}
      <a href="https://openmaptiles.org/" target="_blank" rel="noreferrer">© OpenMapTiles</a>{' '}
      <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noreferrer">© OpenStreetMap</a>
    </div>
  )
}
