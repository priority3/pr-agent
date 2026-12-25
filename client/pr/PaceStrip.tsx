import { useMemo, useRef, type KeyboardEvent, type PointerEvent } from 'react'

import { barHeights, describeSegment, type RouteSegment } from './route-segments'
import type { ActivityRoute } from './types'
import type { SegmentPick } from './useSegmentPick'

interface Props {
  segments: RouteSegment[]
  activity: ActivityRoute['activity']
  pick: SegmentPick
  /** 点选某一段(null = 取消)。全屏里还要顺带把地图挪过去,所以由外面定。 */
  onPin: (index: number | null) => void
}

const BAR_HEIGHT = 40
/** 手指挪过这么多像素才算在滑,小于它按点一下算。 */
const DRAG_PX = 6

/** 路线图下面那排每公里配速柱:点一根或左右滑,图上就标出是哪段路。 */
export default function PaceStrip({ segments, activity, pick, onPin }: Props) {
  const ref = useRef<HTMLDivElement>(null)
  const press = useRef<{ x: number; dragged: boolean } | null>(null)
  const heights = useMemo(() => barHeights(segments), [segments])
  // 数字标在哪几根下面:20 公里以内每 5 公里一个,更长的稀一些;不到 5 公里就每根都标
  const labelStep = segments.length <= 6 ? 1 : segments.length <= 32 ? 5 : 10
  const total = segments[segments.length - 1].to

  const indexAt = (clientX: number) => {
    const box = ref.current!.getBoundingClientRect()
    const meters = ((clientX - box.left) / box.width) * total
    const index = segments.findIndex(segment => meters <= segment.to)
    return index < 0 ? segments.length - 1 : index
  }

  const onPointerMove = (event: PointerEvent) => {
    if (press.current && Math.abs(event.clientX - press.current.x) > DRAG_PX) press.current.dragged = true
    // 手指按下还没滑动时先不亮:多半是要上下滚聊天,一路过一路闪很烦
    if (event.pointerType === 'mouse' || press.current?.dragged) pick.hover(indexAt(event.clientX))
  }
  const onPointerDown = (event: PointerEvent) => {
    if (event.button !== 0) return
    press.current = { x: event.clientX, dragged: false }
    event.currentTarget.setPointerCapture(event.pointerId)
  }
  const onPointerUp = (event: PointerEvent) => {
    const { dragged } = press.current ?? { dragged: false }
    if (!press.current) return
    press.current = null
    const index = indexAt(event.clientX)
    // 再点一次同一根就取消
    onPin(!dragged && index === pick.pinned ? null : index)
  }
  const cancel = () => {
    press.current = null
    pick.hover(null)
  }
  const onKeyDown = (event: KeyboardEvent) => {
    const last = segments.length - 1
    const now = pick.pinned ?? -1
    const next = { ArrowRight: now + 1, ArrowUp: now + 1, ArrowLeft: now - 1, ArrowDown: now - 1, Home: 0, End: last }[event.key]
    if (next === undefined) return
    event.preventDefault()
    onPin(Math.max(0, Math.min(last, next)))
  }

  const active = pick.active === null ? null : segments[pick.active]
  const text = active ? describeSegment(active, activity) : null
  return (
    <div className="pr-num mt-2">
      <div className="truncate text-[12px] leading-[18px]" style={{ color: 'var(--pr-muted)' }}>
        {text
          ? <><span className="font-medium" style={{ color: 'var(--pr-text)' }}>{text.title}</span> · {text.detail}</>
          : `每公里${activity.type === 'cycling' ? '速度' : '配速'}，越高越快。点一根看是哪段路`}
      </div>
      <div
        ref={ref}
        role="slider"
        tabIndex={0}
        aria-label={`每公里${activity.type === 'cycling' ? '速度' : '配速'}`}
        aria-valuemin={1}
        aria-valuemax={segments.length}
        aria-valuenow={(pick.pinned ?? 0) + 1}
        aria-valuetext={pick.pinned === null ? '还没选' : Object.values(describeSegment(segments[pick.pinned], activity)).join('，')}
        className="pr-strip mt-1 flex select-none"
        // 短跑只有两三根,铺满一整行会散得看不出是一组
        style={{ maxWidth: segments.length * 44 }}
        onPointerMove={onPointerMove}
        onPointerDown={onPointerDown}
        onPointerUp={onPointerUp}
        onPointerCancel={cancel}
        onPointerLeave={event => { if (event.pointerType === 'mouse' && !press.current) cancel() }}
        onKeyDown={onKeyDown}
      >
        {segments.map((segment, index) => (
          // 列宽按这一段的长度分,最后不足 1 公里的那根就窄一些
          <div key={index} data-on={index === pick.active ? '1' : undefined} className="min-w-0" style={{ flex: `${segment.to - segment.from} 0 0` }}>
            <div className="flex items-end justify-center" style={{ height: BAR_HEIGHT }}>
              <i style={{ height: Math.max(2, heights[index] * BAR_HEIGHT) }} />
            </div>
            <div className="flex h-[14px] justify-center text-[10px] leading-[14px]">
              {segment.kilometer && (segment.kilometer === 1 || segment.kilometer % labelStep === 0) ? <span>{segment.kilometer}</span> : null}
            </div>
          </div>
        ))}
      </div>
    </div>
  )
}
