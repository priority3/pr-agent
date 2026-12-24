/**
 * 把一条路线摆进固定大小的画框:算中心点和缩放、把经纬度投成像素。
 * 底图(base-map.ts)按同一个中心点和缩放去画,两层才能严丝合缝。
 */

/** 地图库的约定:缩放 0 级时整个世界是 512 像素宽。 */
const WORLD = 512
/** 路线离画框边缘至少留多少,起终点的圆点也要放得下。 */
const PADDING = 28
/** 再大就只剩几条街,几百米的短路线会被放得失去方位感。 */
const MAX_ZOOM = 15.5

export interface RouteView {
  /** [经度, 纬度],地图库的顺序。 */
  center: [number, number]
  zoom: number
  /** SVG path 的 d。 */
  path: string
  start: [number, number]
  end: [number, number]
}

/** 经纬度 → 网络墨卡托世界坐标,横竖都在 0~1。 */
function project([lat, lng]: [number, number]): [number, number] {
  const sin = Math.sin((Math.max(-85, Math.min(85, lat)) * Math.PI) / 180)
  return [lng / 360 + 0.5, 0.5 - Math.log((1 + sin) / (1 - sin)) / (4 * Math.PI)]
}

/** project 的反算。 */
function unproject([x, y]: [number, number]): [number, number] {
  return [(Math.atan(Math.sinh(Math.PI * (1 - 2 * y))) * 180) / Math.PI, (x - 0.5) * 360]
}

export function fitRoute(points: Array<[number, number]>, width: number, height: number): RouteView {
  const world = points.map(project)
  const xs = world.map(p => p[0])
  const ys = world.map(p => p[1])
  const [minX, maxX, minY, maxY] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)]
  const [midX, midY] = [(minX + maxX) / 2, (minY + maxY) / 2]

  // 整条路线刚好装进画框的缩放级别;只有一个方向有跨度(或原地不动)时除以 0 得到 Infinity,由上限兜住
  const fit = (span: number, room: number) => Math.log2(Math.max(room, 1) / (span * WORLD))
  const zoom = Math.max(0, Math.min(MAX_ZOOM, fit(maxX - minX, width - PADDING * 2), fit(maxY - minY, height - PADDING * 2)))

  const scale = WORLD * 2 ** zoom
  const pixels = world.map(([x, y]): [number, number] => [
    Number(((x - midX) * scale + width / 2).toFixed(1)),
    Number(((y - midY) * scale + height / 2).toFixed(1)),
  ])
  const [lat, lng] = unproject([midX, midY])
  return {
    center: [lng, lat],
    zoom,
    path: pixels.map(([x, y], i) => `${i ? 'L' : 'M'}${x} ${y}`).join(''),
    start: pixels[0],
    end: pixels[pixels.length - 1],
  }
}
