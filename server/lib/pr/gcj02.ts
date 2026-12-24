/**
 * GCJ-02(国内地图加偏坐标)→ WGS-84(国际标准坐标)。
 *
 * Reason: Keep 给的轨迹是 GCJ-02,Strava 给的是 WGS-84。底图用的是国际标准坐标,
 * Keep 的轨迹不转就画上去,整条路线会偏出去几百米,落在隔壁街区。
 */
export interface LatLng {
  lat: number
  lng: number
}

/** 克拉索夫斯基椭球:长半轴(米)与第一偏心率平方,GCJ-02 的加偏公式用的就是这一组。 */
const AXIS = 6378245
const ECCENTRICITY_SQUARED = 0.006693421622965943

/** 只有国内的坐标加了偏,境外两套坐标是一回事。 */
function insideChina({ lat, lng }: LatLng): boolean {
  return lng >= 72.004 && lng <= 137.8347 && lat >= 0.8293 && lat <= 55.8271
}

/** 某个 WGS-84 点被加了多少偏(度)。公开的标准公式,数字都是公式自带的常数。 */
function offsetAt({ lat, lng }: LatLng): LatLng {
  const x = lng - 105
  const y = lat - 35
  const root = Math.sqrt(Math.abs(x))
  const wave = 20 * Math.sin(6 * x * Math.PI) + 20 * Math.sin(2 * x * Math.PI)
  const north =
    -100 + 2 * x + 3 * y + 0.2 * y * y + 0.1 * x * y + 0.2 * root +
    (2 / 3) * (wave + 20 * Math.sin(y * Math.PI) + 40 * Math.sin((y / 3) * Math.PI) + 160 * Math.sin((y / 12) * Math.PI) + 320 * Math.sin((y * Math.PI) / 30))
  const east =
    300 + x + 2 * y + 0.1 * x * x + 0.1 * x * y + 0.1 * root +
    (2 / 3) * (wave + 20 * Math.sin(x * Math.PI) + 40 * Math.sin((x / 3) * Math.PI) + 150 * Math.sin((x / 12) * Math.PI) + 300 * Math.sin((x / 30) * Math.PI))

  const radians = (lat * Math.PI) / 180
  const curvature = 1 - ECCENTRICITY_SQUARED * Math.sin(radians) ** 2
  const meridian = (AXIS * (1 - ECCENTRICITY_SQUARED)) / (curvature * Math.sqrt(curvature))
  const parallel = (AXIS / Math.sqrt(curvature)) * Math.cos(radians)
  return { lat: (north * 180) / (meridian * Math.PI), lng: (east * 180) / (parallel * Math.PI) }
}

export function wgs84ToGcj02(point: LatLng): LatLng {
  if (!insideChina(point)) return point
  const offset = offsetAt(point)
  return { lat: point.lat + offset.lat, lng: point.lng + offset.lng }
}

/**
 * 加偏公式没有解析反解,所以迭代逼近:先当作没偏,算出偏移减掉,再用更准的点重算。
 * 偏移量变化很缓,3 次之后误差已经远小于 1 米。
 */
export function gcj02ToWgs84(point: LatLng): LatLng {
  if (!insideChina(point)) return point
  let guess = point
  for (let i = 0; i < 3; i++) {
    const offset = offsetAt(guess)
    guess = { lat: point.lat - offset.lat, lng: point.lng - offset.lng }
  }
  return guess
}
