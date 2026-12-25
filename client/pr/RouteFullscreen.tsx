import type { Map as MapLibre, MapMouseEvent, StyleSpecification } from 'maplibre-gl'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { flushSync } from 'react-dom'

import { DARK_MAP_FILTER, MAP_STYLES } from './base-map'
import { CloseIcon, MinusIcon, PlusIcon } from './icons'
import PaceStrip from './PaceStrip'
import RouteOverlay, { MapCredit, MarksButton } from './RouteOverlay'
import { locateSegment, sliceLine, type RouteSegment } from './route-segments'
import { fitCamera, place, unproject, type RouteView, type XY } from './route-view'
import { useIsDark } from './theme-mode'
import type { ActivityRoute } from './types'
import type { SegmentPick } from './useSegmentPick'

interface Props {
  route: ActivityRoute
  world: XY[]
  segments: RouteSegment[]
  pick: SegmentPick
  summary: string
  onClose: () => void
}

/**
 * 什么都不画的底图。
 *
 * Reason: 底图样式没加载好之前,地图库不响应任何拖动和缩放。先给一张空白的,全屏一打开就能操作,
 * 底图服务连不上时也还能放大看路线。
 */
const BLANK_STYLE: StyleSpecification = { version: 8, sources: {}, layers: [] }

/** 点在路线多近算点中(像素)。 */
export const HIT_PX = 20

/**
 * 全屏路线图:能拖、能缩放的活地图,路线还是用同一个图层盖在上面。
 *
 * Reason: 路线不交给地图库画,而是每次镜头一动就按新镜头重投一遍。这样和聊天里的小图是同一套画法,
 * 底图没加载出来时照样看得到路线,深色底图提亮时也不会把路线一起洗白。
 */
export default function RouteFullscreen({ route, world, segments, pick, summary, onClose }: Props) {
  const dialogRef = useRef<HTMLDialogElement>(null)
  const frameRef = useRef<HTMLDivElement>(null)
  const [view, setView] = useState<RouteView | null>(null)
  const [map, setMap] = useState<MapLibre | null>(null)
  const [base, setBase] = useState<'loading' | 'ready' | 'failed'>('loading')
  const dark = useIsDark()

  // 弹层先打开才量得出画框多大;地图库还在下载时,先把路线按装满画框的镜头摆好
  useLayoutEffect(() => {
    const dialog = dialogRef.current!
    if (!dialog.open) dialog.showModal()
    const { clientWidth: width, clientHeight: height } = frameRef.current!
    setView({ ...fitCamera(world, width, height), width, height })
  }, [world])

  useEffect(() => {
    const container = frameRef.current!.querySelector<HTMLDivElement>('[data-map]')!
    const frame = frameRef.current!
    let current: MapLibre | undefined
    let disposed = false
    void import('./map-lib').then(({ Map }) => {
      if (disposed) return
      const camera = fitCamera(world, frame.clientWidth, frame.clientHeight)
      const created = new Map({
        container,
        ...camera,
        style: BLANK_STYLE,
        minZoom: Math.max(0, camera.zoom - 2),
        maxZoom: 18,
        attributionControl: false,
        // 只留平移和缩放:转了方向、倾斜了,路线就不能这么简单地重投,也没有用处
        dragRotate: false,
        pitchWithRotate: false,
        touchPitch: false,
      })
      current = created
      created.touchZoomRotate.disableRotation()
      created.keyboard.disableRotation()
      // Reason: 地图在自己的绘制帧里移动,React 默认攒到下一帧才更新,路线会慢半拍、看着在底图上打滑
      const sync = () => flushSync(() => {
        const { lng, lat } = created.getCenter()
        setView({ center: [lng, lat], zoom: created.getZoom(), width: frame.clientWidth, height: frame.clientHeight })
      })
      created.on('move', sync)
      created.on('resize', sync)
      setMap(created)
    }).catch(() => {
      // 地图库没下载下来,或这台设备画不了:路线和配速柱照常能用,只是不能缩放
      if (!disposed) setBase('failed')
    })
    return () => {
      disposed = true
      current?.remove()
      setMap(null)
    }
  }, [world])

  // 真正的底图单独取,取到再换上;开着全屏时切换深浅色也走这里
  useEffect(() => {
    if (!map) return
    const controller = new AbortController()
    setBase('loading')
    fetch(dark ? MAP_STYLES.dark : MAP_STYLES.light, { signal: controller.signal })
      .then(response => (response.ok ? response.json() : Promise.reject(new Error(String(response.status)))))
      .then((style: StyleSpecification) => {
        if (controller.signal.aborted) return
        map.setStyle(style, { diff: false })
        map.once('idle', () => setBase('ready'))
      })
      .catch(() => {
        if (!controller.signal.aborted) setBase('failed')
      })
    return () => controller.abort()
  }, [map, dark])

  const pixels = useMemo(() => (view ? place(world, view) : null), [world, view])

  /** 选中的那段不在画面里就把地图挪过去,已经看得到就不动。 */
  const pinAndShow = (index: number | null) => {
    pick.pin(index)
    if (index === null || !map || !view || !pixels) return
    const { from, to } = segments[index]
    const visible = ([x, y]: XY) => x >= 24 && x <= view.width - 24 && y >= 24 && y <= view.height - 24
    if (sliceLine(pixels, route.along, from, to).every(visible)) return
    const line = sliceLine(world, route.along, from, to)
    const middle = (axis: 0 | 1) => (Math.min(...line.map(p => p[axis])) + Math.max(...line.map(p => p[axis]))) / 2
    map.easeTo({ center: unproject([middle(0), middle(1)]), duration: 450 })
  }

  // 用地图库的事件而不是网页的 click:它会把「拖完地图松手」排除掉
  useEffect(() => {
    if (!map || !pixels) return
    const near = (event: MapMouseEvent) => {
      const hit = locateSegment(pixels, route.along, segments, [event.point.x, event.point.y])
      return hit && hit.distance <= HIT_PX ? hit.index : null
    }
    const onClick = (event: MapMouseEvent) => {
      const index = near(event)
      pick.pin(index === pick.pinned ? null : index)
    }
    const canHover = window.matchMedia('(hover: hover)').matches
    const onMove = (event: MapMouseEvent) => {
      if (!canHover || event.originalEvent.buttons) return
      const index = near(event)
      pick.hover(index)
      map.getCanvas().style.cursor = index === null ? '' : 'pointer'
    }
    const onOut = () => pick.hover(null)
    map.on('click', onClick)
    map.on('mousemove', onMove)
    map.on('mouseout', onOut)
    return () => {
      map.off('click', onClick)
      map.off('mousemove', onMove)
      map.off('mouseout', onOut)
    }
  }, [map, pixels, route.along, segments, pick])

  const active = pick.active === null ? null : segments[pick.active]
  return (
    <dialog
      ref={dialogRef}
      aria-label={`路线图：${summary}`}
      className="pr-map-dialog m-0 h-dvh max-h-none w-full max-w-none overflow-hidden p-0 md:m-auto md:h-[88dvh] md:w-[min(1080px,92vw)] md:rounded-2xl"
      style={{ background: 'var(--pr-bg)', color: 'var(--pr-text)', overscrollBehavior: 'contain' }}
      onCancel={event => {
        event.preventDefault()
        onClose()
      }}
      // 点到弹层外面的遮罩时,事件的目标是 dialog 自己
      onClick={event => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <div className="flex h-full flex-col" style={{ paddingTop: 'var(--pr-safe-top)' }}>
        <div className="flex items-center justify-between gap-3 py-2 pl-4 pr-2">
          <div className="pr-num min-w-0 truncate text-[13px]">{summary}</div>
          <button type="button" onClick={onClose} aria-label="关闭全屏地图" className="pr-tap flex h-10 w-10 shrink-0 items-center justify-center rounded-full">
            <CloseIcon size={20} />
          </button>
        </div>
        <div ref={frameRef} className="relative min-h-0 flex-1 overflow-hidden" style={{ background: 'var(--pr-sel)' }}>
          {/* 位置写成内联:地图库自己的样式会把 position 改成 relative,类名压不过它 */}
          <div data-map style={{ position: 'absolute', inset: 0, filter: dark ? DARK_MAP_FILTER : undefined }} />
          {view && pixels && (
            <RouteOverlay pixels={pixels} along={route.along} segments={segments} active={active} width={view.width} height={view.height} label={`路线图：${summary}`} />
          )}
          <div className="absolute right-3 top-3 flex flex-col gap-2">
            {map && (
              <>
                <button type="button" className="pr-map-btn pr-tap" aria-label="放大" onClick={() => map.zoomIn()}><PlusIcon size={18} /></button>
                <button type="button" className="pr-map-btn pr-tap" aria-label="缩小" onClick={() => map.zoomOut()}><MinusIcon size={18} /></button>
                <button type="button" className="pr-map-btn pr-tap text-[11px]" aria-label="回到整条路线" onClick={() => map.easeTo({ ...fitCamera(world, frameRef.current!.clientWidth, frameRef.current!.clientHeight), duration: 450 })}>全程</button>
              </>
            )}
            {segments.length > 0 && <MarksButton />}
          </div>
          <MapCredit note={{ loading: '底图加载中 · ', ready: '', failed: '底图没加载出来 · ' }[base]} />
        </div>
        <div className="px-4 pt-1" style={{ paddingBottom: 'calc(var(--pr-safe-bottom) + 10px)' }}>
          {segments.length > 0 && <PaceStrip segments={segments} activity={route.activity} pick={pick} onPin={pinAndShow} />}
        </div>
      </div>
    </dialog>
  )
}
