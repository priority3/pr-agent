/** 路线图上的公里数字显不显示。选一次就记住,页面上所有路线图一起变。 */
import { useSyncExternalStore } from 'react'

const STORAGE_KEY = 'pr_route_marks'
const listeners = new Set<() => void>()

function readShown(): boolean {
  try {
    return localStorage.getItem(STORAGE_KEY) !== 'off'
  } catch {
    return true
  }
}

let shown = readShown()

export function toggleMarks() {
  shown = !shown
  try {
    localStorage.setItem(STORAGE_KEY, shown ? 'on' : 'off')
  } catch {
    // 隐私模式写不进去:这次照样生效,只是下次打开又回到默认
  }
  listeners.forEach(notify => notify())
}

export function useMarksShown(): boolean {
  return useSyncExternalStore(
    notify => {
      listeners.add(notify)
      return () => listeners.delete(notify)
    },
    () => shown,
  )
}
