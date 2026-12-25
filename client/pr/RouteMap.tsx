import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent, type PointerEvent } from 'react'

import { DARK_MAP_FILTER, renderBaseMap, type BaseMapImage } from './base-map'
import { ApiError, fetchRoute } from './data'
import { fullDayLabel, pace } from './format'
import { ExpandIcon } from './icons'
import PaceStrip from './PaceStrip'
import RouteFullscreen, { HIT_PX } from './RouteFullscreen'
import RouteOverlay, { MapCredit, MarksButton } from './RouteOverlay'
import { buildSegments, locateSegment, type RouteSegment } from './route-segments'
import { fitCamera, place, project, type RouteView, type XY } from './route-view'
import { useIsDark } from './theme-mode'
import type { ActivityRoute } from './types'
import { useOverlayHistory } from './useOverlayHistory'
import { useSegmentPick, type SegmentPick } from './useSegmentPick'

type State = { kind: 'loading' } | { kind: 'ready'; route: ActivityRoute } | { kind: 'none' } | { kind: 'error' }

/** 先占住位置:图是回复写完后才去取的,高度晚一步出来会把正在看的内容顶走。 */
const FRAME_HEIGHT = 'clamp(220px, 58vw, 340px)'
/** 图下面的说明一行 + 配速柱。 */
const STRIP_HEIGHT = 101

/** 回复下面的路线图:按活动 id 自己取轨迹,底图没加载出来时路线照样看得到。 */
export default function RouteMap({ activityId }: { activityId: string }) {
  const [state, setState] = useState<State>({ kind: 'loading' })

  const load = useCallback(async () => {
    setState({ kind: 'loading' })
    try {
      setState({ kind: 'ready', route: await fetchRoute(activityId) })
    } catch (error) {
      setState({ kind: error instanceof ApiError && error.status === 404 ? 'none' : 'error' })
    }
  }, [activityId])

  useEffect(() => {
    void load()
  }, [load])

  if (state.kind === 'none') {
    return <div className="mt-2.5 text-[12px]" style={{ color: 'var(--pr-muted)' }}>这次运动没有轨迹</div>
  }
  if (state.kind === 'error') {
    return (
      <div className="mt-2.5 flex items-center gap-2 text-[12px]" style={{ color: 'var(--pr-muted)' }}>
        <span>路线没加载出来</span>
        <button
          type="button"
          onClick={() => void load()}
          className="pr-tap rounded-full px-2 py-0.5"
          style={{ border: '1px solid var(--pr-line-strong)', color: 'var(--pr-text-2)' }}
        >
          重试
        </button>
      </div>
    )
  }
  if (state.kind === 'loading') {
    return (
      <div className="mt-2.5" aria-busy="true" aria-label="正在加载路线图">
        <div className="pr-skel" style={{ height: FRAME_HEIGHT, borderRadius: 12 }} />
        {/* 下面的说明和配速柱也要占住位置,不然图一出来它们会被挤到输入框后面 */}
        <div className="mt-1.5" style={{ height: STRIP_HEIGHT }} />
      </div>
    )
  }

  return <RouteFigure route={state.route} />
}

function RouteFigure({ route }: { route: ActivityRoute }) {
  const { activity, along } = route
  const world = useMemo(() => route.points.map(project), [route])
  const segments = useMemo(() => buildSegments(route), [route])
  const pick = useSegmentPick()
  const fullscreen = useOverlayHistory()
  const summary = [fullDayLabel(activity.startTime), `${(activity.distance / 1000).toFixed(2)} 公里`, ...(activity.averagePace && activity.type !== 'cycling' ? [`配速 ${pace(activity.averagePace)}`] : [])].join(' · ')
  return (
    <figure className="mt-2.5">
      <Frame world={world} along={along} segments={segments} pick={pick} label={`路线图：${summary}`} onExpand={fullscreen.show} />
      <figcaption className="pr-meta mt-1.5 flex flex-wrap items-center justify-between gap-x-3 text-[11px]" style={{ color: 'var(--pr-muted)' }}>
        <span>{summary}</span>
        <span className="flex items-center gap-2.5">
          <Legend kind="start" text="起点" />
          <Legend kind="end" text="终点" />
        </span>
      </figcaption>
      {segments.length > 0 && <PaceStrip segments={segments} activity={activity} pick={pick} onPin={pick.pin} />}
      {fullscreen.open && <RouteFullscreen route={route} world={world} segments={segments} pick={pick} summary={summary} onClose={fullscreen.hide} />}
    </figure>
  )
}

interface FrameProps {
  world: XY[]
  along: number[]
  segments: RouteSegment[]
  pick: SegmentPick
  label: string
  onExpand: () => void
}

/** 聊天里的小图:底图是一张截图,不能拖(免得抢了上下滚动);点路线选公里,点别处看全屏。 */
function Frame({ world, along, segments, pick, label, onExpand }: FrameProps) {
  const ref = useRef<HTMLDivElement>(null)
  const [size, setSize] = useState<{ width: number; height: number } | null>(null)
  const [visible, setVisible] = useState(false)
  const [base, setBase] = useState<BaseMapImage | 'failed' | null>(null)
  const dark = useIsDark()

  // 画框宽度随屏幕变(横竖屏、桌面窗口),路线要按实际像素重新摆;滚到附近才去画底图
  useEffect(() => {
    const el = ref.current
    if (!el) return
    const resize = new ResizeObserver(() => {
      setSize(prev => (prev?.width === el.clientWidth && prev.height === el.clientHeight ? prev : { width: el.clientWidth, height: el.clientHeight }))
    })
    const approach = new IntersectionObserver(entries => {
      if (!entries.some(entry => entry.isIntersecting)) return
      setVisible(true)
      approach.disconnect()
    }, { rootMargin: '400px' })
    resize.observe(el)
    approach.observe(el)
    return () => {
      resize.disconnect()
      approach.disconnect()
    }
  }, [])

  const view = useMemo<RouteView | null>(() => (size && size.width > 0 ? { ...fitCamera(world, size.width, size.height), ...size } : null), [world, size])
  const pixels = useMemo(() => (view ? place(world, view) : null), [world, view])

  useEffect(() => {
    if (!view || !visible) return
    const controller = new AbortController()
    setBase(null)
    renderBaseMap({ ...view, dark }, controller.signal)
      .then(setBase)
      .catch(() => {
        if (!controller.signal.aborted) setBase('failed')
      })
    return () => controller.abort()
  }, [view, visible, dark])

  const segmentUnder = (event: MouseEvent) => {
    if (!pixels) return null
    const box = event.currentTarget.getBoundingClientRect()
    const hit = locateSegment(pixels, along, segments, [event.clientX - box.left, event.clientY - box.top])
    return hit && hit.distance <= HIT_PX ? hit.index : null
  }
  const onClick = (event: MouseEvent) => {
    const index = segmentUnder(event)
    if (index === null) onExpand()
    else pick.pin(index === pick.pinned ? null : index)
  }
  const onPointerMove = (event: PointerEvent) => {
    if (event.pointerType === 'mouse') pick.hover(segmentUnder(event))
  }

  const note = base === 'failed' ? '底图没加载出来 · ' : !base ? '底图加载中 · ' : base.partial ? '底图没加载全 · ' : ''
  return (
    <div
      ref={ref}
      className="relative cursor-pointer overflow-hidden"
      style={{ height: FRAME_HEIGHT, borderRadius: 12, background: 'var(--pr-sel)', border: '1px solid var(--pr-line)' }}
      onClick={onClick}
      onPointerMove={onPointerMove}
      onPointerLeave={() => pick.hover(null)}
    >
      {/* 刚切换深浅色时手里还是上一套底图,先不显示,免得闪一下白 */}
      {base && base !== 'failed' && base.dark === dark && (
        <img
          src={base.url}
          alt=""
          draggable={false}
          className="pr-rise absolute inset-0 h-full w-full select-none"
          style={{ filter: dark ? DARK_MAP_FILTER : undefined }}
        />
      )}
      {view && pixels && (
        <RouteOverlay pixels={pixels} along={along} segments={segments} active={pick.active === null ? null : segments[pick.active]} width={view.width} height={view.height} label={label} />
      )}
      <div className="absolute right-2 top-2 flex flex-col gap-1.5">
        <button
          type="button"
          aria-label="全屏看路线图"
          title="全屏看路线图"
          className="pr-map-btn pr-tap"
          onClick={event => {
            event.stopPropagation()
            onExpand()
          }}
        >
          <ExpandIcon />
        </button>
        {segments.length > 0 && <MarksButton />}
      </div>
      <MapCredit note={note} />
    </div>
  )
}

function Legend({ kind, text }: { kind: 'start' | 'end'; text: string }) {
  return (
    <span className="flex items-center gap-1">
      <svg width={10} height={10} aria-hidden="true">
        {kind === 'start'
          ? <circle cx={5} cy={5} r={3.5} fill="#fff" stroke="#111114" strokeWidth={2} />
          : <circle cx={5} cy={5} r={4} fill="#111114" stroke="#fff" strokeWidth={1} />}
      </svg>
      {text}
    </span>
  )
}
