import { useEffect, useState } from 'react'

import { fetchHealthStatus } from './data'
import { Spinner } from './icons'

/** 从快捷指令回来后,多久问一次服务端、最多等多久 */
const POLL_MS = 2_000
const WAIT_MS = 90_000

/** iPadOS 的 Safari 自称 Macintosh,靠触点数区分 */
const isIos = () => /iPhone|iPad|iPod/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1)

type Phase = { kind: 'idle' } | { kind: 'waiting' } | { kind: 'received'; labels: string[] } | { kind: 'timeout' }

/**
 * 「同步身体数据」:打开手机上的快捷指令,由它把「健康」里的数据发给服务器。
 *
 * Reason: 睡眠、步数只存在手机的「健康」里,服务器和网页都读不到,只能请快捷指令代劳;
 * iOS 也不允许网页在后台运行它,所以必须由用户点一下,跑完再切回来。
 */
export default function HealthSyncAction({ shortcut, onAskAgain }: { shortcut: string; onAskAgain: () => void }) {
  const [phase, setPhase] = useState<Phase>({ kind: 'idle' })

  // Reason: 从快捷指令切回来时 Safari 常把页面整个重载,等待状态就丢了。
  // 所以按钮一出现先查一次:数据其实已经到了,就直接显示「已收到」。
  useEffect(() => {
    let alive = true
    void fetchHealthStatus().then(status => {
      if (alive && status.receivedToday) setPhase({ kind: 'received', labels: status.received })
    }).catch(() => {})
    return () => { alive = false }
  }, [])

  useEffect(() => {
    if (phase.kind !== 'waiting') return
    let alive = true
    const deadline = Date.now() + WAIT_MS
    const timer = setInterval(async () => {
      // 人还在快捷指令那边时页面在后台,这时不查
      if (document.visibilityState !== 'visible') return
      const status = await fetchHealthStatus().catch(() => null)
      if (!alive) return
      if (status?.receivedToday) setPhase({ kind: 'received', labels: status.received })
      else if (Date.now() > deadline) setPhase({ kind: 'timeout' })
    }, POLL_MS)
    return () => {
      alive = false
      clearInterval(timer)
    }
  }, [phase.kind])

  const buttonStyle = { border: '1px solid var(--pr-line-strong)', color: 'var(--pr-text)', background: 'var(--pr-sel)' }
  const note = (text: string) => <span style={{ color: 'var(--pr-muted)' }}>{text}</span>

  if (phase.kind !== 'received' && !isIos()) {
    return <div className="mt-2.5 text-[12px]">{note(`身体数据在手机上：在 iPhone 上运行一次「${shortcut}」就能同步过来。`)}</div>
  }

  return (
    <div className="mt-2.5 flex flex-wrap items-center gap-2 text-[12px]" aria-live="polite">
      {phase.kind === 'received' ? (
        <>
          {note(`已收到：${phase.labels.join('、')}`)}
          <button type="button" onClick={onAskAgain} className="pr-tap rounded-full px-3 py-1.5" style={buttonStyle}>再问一次</button>
        </>
      ) : (
        <>
          <a
            href={`shortcuts://run-shortcut?name=${encodeURIComponent(shortcut)}`}
            onClick={() => setPhase({ kind: 'waiting' })}
            className="pr-tap rounded-full px-3 py-1.5"
            style={buttonStyle}
          >
            {phase.kind === 'timeout' ? '再同步一次' : '同步身体数据'}
          </a>
          {phase.kind === 'waiting' && <><Spinner size={11} />{note('快捷指令跑完后切回这里')}</>}
          {phase.kind === 'timeout' && note(`还没收到，确认手机上有「${shortcut}」这个快捷指令`)}
        </>
      )}
    </div>
  )
}
