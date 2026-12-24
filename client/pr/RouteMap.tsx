import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import { renderBaseMap, type BaseMapImage } from './base-map'
import { ApiError, fetchRoute } from './data'
import { fullDayLabel, pace } from './format'
import { fitRoute } from './route-view'
import { useIsDark } from './theme-mode'
import type { ActivityRoute } from './types'

type State = { kind: 'loading' } | { kind: 'ready'; route: ActivityRoute } | { kind: 'none' } | { kind: 'error' }

/** 先占住位置:图是回复写完后才去取的,高度晚一步出来会把正在看的内容顶走。 */
const FRAME_HEIGHT = 'clamp(220px, 58vw, 340px)'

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
        {/* 下面那行说明的位置也要占住,不然图一出来它会被挤到输入框后面 */}
        <div className="mt-1.5 text-[11px]">&nbsp;</div>
      </div>
    )
  }

  const { activity, points } = state.route
  const summary = [fullDayLabel(activity.startTime), `${(activity.distance / 1000).toFixed(2)} 公里`, ...(activity.averagePace && activity.type !== 'cycling' ? [`配速 ${pace(activity.averagePace)}`] : [])].join(' · ')
  return (
    <figure className="mt-2.5">
      <Frame points={points} label={`路线图：${summary}`} />
      <figcaption className="pr-meta mt-1.5 flex flex-wrap items-center justify-between gap-x-3 text-[11px]" style={{ color: 'var(--pr-muted)' }}>
        <span>{summary}</span>
        <span className="flex items-center gap-2.5">
          <Legend kind="start" text="起点" />
          <Legend kind="end" text="终点" />
        </span>
      </figcaption>
    </figure>
  )
}

function Frame({ points, label }: { points: Array<[number, number]>; label: string }) {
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

  const view = useMemo(() => (size && size.width > 0 ? fitRoute(points, size.width, size.height) : null), [points, size])

  useEffect(() => {
    if (!view || !size || !visible) return
    const controller = new AbortController()
    setBase(null)
    renderBaseMap({ center: view.center, zoom: view.zoom, ...size, dark }, controller.signal)
      .then(setBase)
      .catch(() => {
        if (!controller.signal.aborted) setBase('failed')
      })
    return () => controller.abort()
  }, [view, size, visible, dark])

  const note = base === 'failed' ? '底图没加载出来 · ' : base?.partial ? '底图没加载全 · ' : ''
  return (
    <div
      ref={ref}
      className="relative overflow-hidden"
      style={{ height: FRAME_HEIGHT, borderRadius: 12, background: 'var(--pr-sel)', border: '1px solid var(--pr-line)' }}
    >
      {/* 刚切换深浅色时手里还是上一套底图,先不显示,免得闪一下白 */}
      {base && base !== 'failed' && base.dark === dark && (
        <img
          src={base.url}
          alt=""
          draggable={false}
          className="pr-rise absolute inset-0 h-full w-full select-none"
          // 这套深色底图偏暗,路名在手机上几乎看不清
          style={{ filter: dark ? 'brightness(1.8)' : undefined }}
        />
      )}
      {view && size && (
        <svg className="absolute inset-0" width={size.width} height={size.height} role="img" aria-label={label}>
          <g fill="none" strokeLinecap="round" strokeLinejoin="round">
            <path d={view.path} stroke="var(--pr-accent-ink)" strokeWidth={6} />
            <path d={view.path} stroke="var(--pr-accent)" strokeWidth={3} />
          </g>
          {/* 绕圈跑时起终点会叠在一起:终点画大一点垫在下面,两个都认得出 */}
          <circle cx={view.end[0]} cy={view.end[1]} r={7} fill="#111114" stroke="#fff" strokeWidth={2} />
          <circle cx={view.start[0]} cy={view.start[1]} r={4} fill="#fff" stroke="#111114" strokeWidth={2} />
        </svg>
      )}
      {/* 地图数据的许可要求署名可见 */}
      <div className="absolute bottom-1 right-1.5 text-[9px]" style={{ color: 'var(--pr-text-2)' }}>
        {note}
        <a href="https://openmaptiles.org/" target="_blank" rel="noreferrer">© OpenMapTiles</a>{' '}
        <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noreferrer">© OpenStreetMap</a>
      </div>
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
