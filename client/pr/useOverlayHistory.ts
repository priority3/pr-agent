import { useCallback, useEffect, useState } from 'react'

/**
 * 全屏弹层的开关,手机的返回键 / 返回手势也能关。
 *
 * Reason: 弹层盖满整屏时,人会下意识按返回。不占一格历史记录的话,这一下退出的是整个聊天页。
 */
export function useOverlayHistory() {
  const [open, setOpen] = useState(false)

  const show = useCallback(() => {
    history.pushState({ prOverlay: true }, '')
    setOpen(true)
  }, [])
  // 关闭统一走「返回」:从按钮关也把刚才占的那格还掉,否则之后要多按一次返回
  const hide = useCallback(() => {
    if (history.state?.prOverlay) history.back()
    else setOpen(false)
  }, [])

  useEffect(() => {
    if (!open) return
    const onPop = () => setOpen(false)
    window.addEventListener('popstate', onPop)
    return () => window.removeEventListener('popstate', onPop)
  }, [open])

  return { open, show, hide }
}
