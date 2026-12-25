import { useCallback, useState } from 'react'

export interface SegmentPick {
  /** 眼下该亮哪一段:鼠标正指着的优先,否则是点选的那段。 */
  active: number | null
  /** 点选的那段。 */
  pinned: number | null
  hover: (index: number | null) => void
  pin: (index: number | null) => void
}

/** 选中第几段。聊天里的小图、配速柱和全屏共用一份,从哪边选都一起亮,关掉全屏也还在。 */
export function useSegmentPick(): SegmentPick {
  const [pinned, setPinned] = useState<number | null>(null)
  const [hovered, setHovered] = useState<number | null>(null)
  const pin = useCallback((index: number | null) => {
    setPinned(index)
    setHovered(null)
  }, [])
  return { active: hovered ?? pinned, pinned, hover: setHovered, pin }
}
