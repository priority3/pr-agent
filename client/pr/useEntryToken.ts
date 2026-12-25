import { useEffect, useState } from 'react'

import { readStoredToken, redeemInvite, storeToken, type RedeemError } from './session'

/** 进页面拿令牌:本地存着的优先,否则拿 URL 上的一次性 t 去兑换。 */
export function useEntryToken() {
  const [token, setToken] = useState<string | null>(null)
  const [ready, setReady] = useState(false)
  // 兑换失败的原因(空态里展示,区分「链接用过了」和「网络不通」)
  const [entryError, setEntryError] = useState<RedeemError | null>(null)

  useEffect(() => {
    let alive = true

    void (async () => {
      const stored = readStoredToken()
      if (stored) {
        if (alive) {
          setToken(stored)
          setReady(true)
        }
        return
      }

      const url = new URL(window.location.href)
      const t = url.searchParams.get('t')
      if (!t) {
        if (alive) setReady(true)
        return
      }

      const outcome = await redeemInvite(t)
      if (!alive) return

      if (outcome.ok) {
        storeToken(outcome.token)
        setToken(outcome.token)
      } else {
        setEntryError(outcome.reason)
      }
      setReady(true)

      // 无论成败都把 t 从地址栏抹掉:成功了它已作废,失败了留着也只会误导人刷新重试。
      url.searchParams.delete('t')
      window.history.replaceState({}, '', url.pathname + url.search)
    })()

    return () => {
      alive = false
    }
  }, [])

  return { token, ready, entryError }
}
