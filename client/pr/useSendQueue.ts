import { useEffect, useState, type RefObject } from 'react'

import { newId } from './helpers'

export interface Draft {
  text: string
  imageUrl: string | null
  checkupId: string | null
}

export interface QueueItem extends Draft {
  id: string
}

interface Deps {
  authHeader: () => HeadersInit
  onAuthError: () => void
  threadId: string | null
  sending: boolean
  /** 历史没载入完、令牌失效时先不发 */
  ready: boolean
  /** 正在进行的那次发送的编号(见 useChatSend),插话靠它找到是哪一轮 */
  turnRef: RefObject<string | null>
  genRef: RefObject<number>
  send: (draft: Draft) => void
  /** 插话被收下:把这句放进对话里 */
  onSteered: (item: QueueItem) => void
  onFail: (message: string) => void
}

const STORE_KEY = 'pr_chat_queue'
/** 新对话在 PR 答完第一条之前还没有会话 id */
const NEW_THREAD = 'new'

type Queues = Record<string, QueueItem[]>

function readStore(): Queues {
  try {
    const saved = JSON.parse(localStorage.getItem(STORE_KEY) ?? '{}') as Queues
    return saved && typeof saved === 'object' ? saved : {}
  } catch {
    return {}
  }
}

/**
 * PR 还在回复时发出的话:默认排队,答完一条接着发下一条;也可以插话,让它马上看到。
 *
 * 每个会话各排各的,存在浏览器里,刷新、切走都不丢。但只有「一直待在这个会话里、上一条
 * 正常答完」才自动往下发;主动停止、出错、切走再回来都先停着等他点。
 * Reason: 出错了还接着发,会一条条全失败;隔了半天回来,排着的话多半已经不合适了。
 */
export function useSendQueue(deps: Deps) {
  const key = deps.threadId ?? NEW_THREAD
  const [queues, setQueues] = useState<Queues>(readStore)
  const [paused, setPaused] = useState(true)
  const [steeringId, setSteeringId] = useState<string | null>(null)
  const items = queues[key] ?? []

  useEffect(() => {
    try {
      const kept = Object.entries(queues).filter(([, list]) => list.length)
      if (kept.length) localStorage.setItem(STORE_KEY, JSON.stringify(Object.fromEntries(kept)))
      else localStorage.removeItem(STORE_KEY)
    } catch {
      // 隐私模式写不了:这次打开期间照样能排,只是刷新会丢
    }
  }, [queues])

  // 每个会话里都找一遍:插话等结果时,新对话可能刚拿到会话 id,这条已经跟过去了
  const remove = (id: string) =>
    setQueues(all => Object.fromEntries(Object.entries(all).map(([at, list]) => [at, list.filter(item => item.id !== id)])))

  // 答完一条接着发下一条。正在插话的那条先等结果,免得又插又发
  useEffect(() => {
    const next = items[0]
    if (!next || paused || deps.sending || !deps.ready || steeringId) return
    remove(next.id)
    deps.send(next)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [items, paused, deps.sending, deps.ready, steeringId])

  function add(draft: Draft): QueueItem {
    const item = { ...draft, id: newId() }
    if (!items.length) setPaused(false)
    setQueues(all => ({ ...all, [key]: [...(all[key] ?? []), item] }))
    return item
  }

  async function steer(item: QueueItem) {
    const turnId = deps.turnRef.current
    if (!turnId || steeringId) return
    const gen = deps.genRef.current
    setSteeringId(item.id)
    try {
      const r = await fetch('/api/pr/chat/steer', {
        method: 'POST',
        headers: { ...deps.authHeader(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ turnId, message: item.text }),
      })
      if (r.ok) {
        remove(item.id)
        // 等结果时切走了会话:这句已经进了那边的历史,别画到眼前这个会话里
        if (deps.genRef.current === gen) deps.onSteered(item)
      } else if (r.status === 401) deps.onAuthError()
      else deps.onFail(r.status === 409 ? '上一条快答完了，这句排在下一条' : '没插上，还在排队')
    } catch {
      deps.onFail('网络出错了，还在排队')
    } finally {
      setSteeringId(null)
    }
  }

  return {
    items,
    paused,
    steeringId,
    add,
    remove,
    steer,
    pause: () => setPaused(true),
    resume: () => setPaused(false),
    /** 新对话刚拿到会话 id:排着的话跟过去 */
    adopt: (id: string) => setQueues(({ [NEW_THREAD]: list = [], ...rest }) => (list.length ? { ...rest, [id]: [...(rest[id] ?? []), ...list] } : rest)),
    /** 会话删掉了,排着的话一起丢 */
    drop: (id: string) => setQueues(({ [id]: _, ...rest }) => rest),
  }
}
