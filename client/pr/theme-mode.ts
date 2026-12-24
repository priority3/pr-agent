/**
 * 明暗主题:跟随系统 / 浅色 / 深色,选择记在这台设备上。
 *
 * 真正生效的那一套写在 <html data-pr-theme="light|dark"> 上,样式(theme.tsx、globals.css)只认它。
 * index.html 里有一小段同样逻辑的内联脚本,在脚本包下载完之前先定好颜色,免得深色下先闪一屏白;
 * 改存储键或取值时两边要一起改。
 */
import { useSyncExternalStore } from 'react'

export type ThemeMode = 'system' | 'light' | 'dark'

export const THEME_MODES: Array<{ value: ThemeMode; label: string }> = [
  { value: 'system', label: '跟随系统' },
  { value: 'light', label: '浅色' },
  { value: 'dark', label: '深色' },
]

const STORAGE_KEY = 'pr_theme'
/** 手机浏览器地址栏的颜色,和页面底色(--pr-bg)一致。 */
const BAR_COLOR = { light: '#ffffff', dark: '#0b0b0d' }

const systemDark = window.matchMedia('(prefers-color-scheme: dark)')
const listeners = new Set<() => void>()
let mode = readMode()

// localStorage 在 Safari 无痕模式下可能直接抛错:读不到当作跟随系统,写不进只在这次打开期间有效
function readMode(): ThemeMode {
  try {
    const stored = localStorage.getItem(STORAGE_KEY)
    return stored === 'light' || stored === 'dark' ? stored : 'system'
  } catch {
    return 'system'
  }
}

const isDark = () => (mode === 'system' ? systemDark.matches : mode === 'dark')

function apply() {
  const theme = isDark() ? 'dark' : 'light'
  document.documentElement.dataset.prTheme = theme
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', BAR_COLOR[theme])
  listeners.forEach(notify => notify())
}

export function setThemeMode(next: ThemeMode) {
  mode = next
  try {
    if (next === 'system') localStorage.removeItem(STORAGE_KEY)
    else localStorage.setItem(STORAGE_KEY, next)
  } catch {
    /* 同上 */
  }
  apply()
}

function subscribe(notify: () => void) {
  listeners.add(notify)
  return () => {
    listeners.delete(notify)
  }
}

export const useThemeMode = (): ThemeMode => useSyncExternalStore(subscribe, () => mode)

/** 现在是不是深色。代码高亮、路线图底图这类拿不到 CSS 变量的地方用。 */
export const useIsDark = (): boolean => useSyncExternalStore(subscribe, isDark)

systemDark.addEventListener('change', apply)
apply()
