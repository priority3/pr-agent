/**
 * 把一条路线摆进画框:算镜头(中心点和缩放)、把经纬度投成像素。
 * 底图(base-map.ts / RouteFullscreen.tsx)用同一个镜头去画,两层才能严丝合缝。
 */

/** 地图库的约定:缩放 0 级时整个世界是 512 像素宽。 */
const WORLD = 512
/** 路线离画框边缘至少留多少,起终点的圆点也要放得下。 */
const PADDING = 28
/** 再大就只剩几条街,几百米的短路线会被放得失去方位感。 */
const MAX_ZOOM = 15.5

/** 横竖两个数:世界坐标(0~1)或画框里的像素。 */
export type XY = [number, number]

export interface Camera {
  /** [经度, 纬度],地图库的顺序。 */
  center: [number, number]
  zoom: number
}

/** 镜头 + 画框大小,定了这些,每个点落在哪个像素就定了。 */
export interface RouteView extends Camera {
  width: number
  height: number
}

/** 经纬度 → 网络墨卡托世界坐标,横竖都在 0~1。 */
export function project([lat, lng]: [number, number]): XY {
  const sin = Math.sin((Math.max(-85, Math.min(85, lat)) * Math.PI) / 180)
  return [lng / 360 + 0.5, 0.5 - Math.log((1 + sin) / (1 - sin)) / (4 * Math.PI)]
}

/** project 的反算,给出地图库要的 [经度, 纬度]。 */
export function unproject([x, y]: XY): [number, number] {
  return [(x - 0.5) * 360, (Math.atan(Math.sinh(Math.PI * (1 - 2 * y))) * 180) / Math.PI]
}

/** 刚好装下整条路线的镜头。 */
export function fitCamera(world: XY[], width: number, height: number): Camera {
  const xs = world.map(p => p[0])
  const ys = world.map(p => p[1])
  const [minX, maxX, minY, maxY] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)]
  // 只有一个方向有跨度(或原地不动)时除以 0 得到 Infinity,由上限兜住
  const fit = (span: number, room: number) => Math.log2(Math.max(room, 1) / (span * WORLD))
  const zoom = Math.max(0, Math.min(MAX_ZOOM, fit(maxX - minX, width - PADDING * 2), fit(maxY - minY, height - PADDING * 2)))
  return { center: unproject([(minX + maxX) / 2, (minY + maxY) / 2]), zoom }
}

/** 世界坐标 → 画框里的像素。 */
export function place(world: XY[], view: RouteView): XY[] {
  const scale = WORLD * 2 ** view.zoom
  const [midX, midY] = project([view.center[1], view.center[0]])
  return world.map(([x, y]) => [
    Number(((x - midX) * scale + view.width / 2).toFixed(1)),
    Number(((y - midY) * scale + view.height / 2).toFixed(1)),
  ])
}

export const toPath = (pixels: XY[]) => pixels.map(([x, y], i) => `${i ? 'L' : 'M'}${x} ${y}`).join('')
