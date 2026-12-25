/**
 * 聊天里路线图的底图:用地图库画一次,截成一张图片,然后把地图销毁。
 *
 * Reason: 聊天里只要「看一眼跑了哪儿」,历史里又可能挂着好几张。留着活的地图,每张都要占一份
 * 显卡资源(浏览器一共只给十几份),还会抢手指的上下滚动;截成图片两个问题都没有。要拖动、放大的话
 * 点开全屏(RouteFullscreen.tsx),那时才有一张活的地图。
 *
 * 底图用 OpenFreeMap:免注册、不限量,国内网络能直连。试过的另外两家(2026-12):CARTO 现在要密钥,
 * 不带的话图片瓦片满屏水印;OpenStreetMap 官方的瓦片从国内服务器连不上。
 */
export const MAP_STYLES = {
  light: 'https://tiles.openfreemap.org/styles/positron',
  dark: 'https://tiles.openfreemap.org/styles/dark',
}
/** 这套深色底图偏暗,路名在手机上几乎看不清。 */
export const DARK_MAP_FILTER = 'brightness(1.8)'
const TIMEOUT_MS = 20_000

export interface BaseMapInput {
  center: [number, number]
  zoom: number
  width: number
  height: number
  dark: boolean
}

export interface BaseMapImage {
  url: string
  dark: boolean
  /** 有几块没加载出来。 */
  partial: boolean
}

export async function renderBaseMap(input: BaseMapInput, signal: AbortSignal): Promise<BaseMapImage> {
  const { Map: MapLibre } = await import('./map-lib')
  signal.throwIfAborted()

  // 必须挂在页面上才量得出大小;放到屏幕外面,用户看不到它画的过程
  const container = document.createElement('div')
  Object.assign(container.style, { position: 'fixed', left: '-9999px', top: '0', width: `${input.width}px`, height: `${input.height}px` })
  document.body.appendChild(container)

  let map: InstanceType<typeof MapLibre> | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await new Promise<BaseMapImage>((resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      // Reason: 标签页在后台时浏览器不让它画,这时到点了也不算失败,切回来会接着画
      const expire = () => {
        if (document.visibilityState === 'hidden') timer = setTimeout(expire, TIMEOUT_MS)
        else reject(new Error('底图加载超时'))
      }
      timer = setTimeout(expire, TIMEOUT_MS)

      const current = new MapLibre({
        container,
        style: input.dark ? MAP_STYLES.dark : MAP_STYLES.light,
        center: input.center,
        zoom: input.zoom,
        interactive: false,
        attributionControl: false,
        fadeDuration: 0,
        pixelRatio: Math.min(window.devicePixelRatio || 1, 3),
        // 截图要求画完的内容还留在画布上
        canvasContextAttributes: { preserveDrawingBuffer: true },
      })
      map = current
      let styled = false
      let partial = false
      current.once('style.load', () => { styled = true })
      current.on('error', event => {
        if (styled) partial = true
        else reject(event.error)
      })
      current.once('idle', () => resolve({ url: current.getCanvas().toDataURL(), dark: input.dark, partial }))
    })
  } finally {
    clearTimeout(timer)
    map?.remove()
    container.remove()
  }
}
