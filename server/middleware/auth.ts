/**
 * Hono 认证中间件(移植自原仓 src/lib/api-helpers.ts 的 withAuth / withPrChatAuth /
 * withHealthImportAuth)。
 *
 * 差异:读会话从 next/headers cookies() 改为 Hono 请求 Cookie 头;token 源从 admin
 * app_settings 改为 env(getRuntimeSetting)。鉴权失败 → 401;处理器抛错 → 交由
 * app.onError 统一 500(与原仓每处理器 try/catch 的 500 行为等价)。
 *
 * 其后 H5 对话那条通路又从「共享 env token」换成了库里的设备令牌(withPrChatAuth,
 * 见 lib/pr/chat-access.ts);其余通路仍是 env 里的共享 token。
 */
import type { Context, MiddlewareHandler } from 'hono'
import { getCookie } from 'hono/cookie'

import { SESSION_COOKIE_NAME, verifySessionToken } from '@/lib/auth'
import { getRuntimeSetting } from '@/lib/config'
import { safeEqual } from '@/lib/crypto'
import { touchChatDevice, verifyChatDeviceToken } from '@/lib/pr/chat-access'

/** 从 Authorization 头提取 Bearer token;缺失/畸形返回 null。 */
function extractBearerToken(headerValue: string | null): string | null {
  const prefix = 'Bearer '
  if (!headerValue?.startsWith(prefix)) return null
  const token = headerValue.slice(prefix.length).trim()
  return token.length > 0 ? token : null
}

/** 当前请求是否持有效 admin 会话 cookie。 */
export function isAuthenticated(c: Context): boolean {
  return verifySessionToken(getCookie(c, SESSION_COOKIE_NAME))
}

/**
 * admin 会话 或 Bearer <token> 二选一,settingKeys 里任意一把对上就放行。上报设备(iOS 快捷指令)带不了会话 cookie,
 * 用共享 token 鉴权;管理端(宿主界面 / curl)走会话 cookie。token 读取失败不升级为 500
 * (降级到会话鉴权)。
 *
 * deniedHint:给设备端看的失败说明。上报是无人值守的,被拒时要在手机上看得懂、在日志里留痕。
 */
function tokenOrSessionAuth(settingKeys: string[], logTag: string, deniedHint?: string): MiddlewareHandler {
  return async (c, next) => {
    const expectedTokens: string[] = []
    for (const settingKey of settingKeys) {
      try {
        const token = await getRuntimeSetting(settingKey)
        if (token) expectedTokens.push(token)
      } catch (error) {
        console.warn(`[${logTag}] 读取 ${settingKey} 失败:`, (error as Error).message)
      }
    }

    const providedToken = extractBearerToken(c.req.header('authorization') ?? null)
    const tokenOk = providedToken != null && expectedTokens.some(token => safeEqual(providedToken, token))
    const sessionOk = tokenOk ? false : isAuthenticated(c)

    if (!tokenOk && !sessionOk) {
      if (!deniedHint) return c.json({ error: 'Unauthorized' }, 401)
      const reason = !expectedTokens.length ? '服务端没配密钥' : providedToken == null ? '请求没带 Bearer 密钥' : '密钥不一致'
      console.warn(`[${logTag}] 拒绝 ${c.req.method} ${c.req.path}:${reason}`)
      return c.json({ error: 'Unauthorized', message: deniedHint }, 401)
    }
    await next()
  }
}

/**
 * H5 对话:admin 会话 或 Bearer <设备令牌>。
 *
 * 设备令牌由一次性入口链接兑换而来(见 lib/pr/chat-access.ts),每台设备一枚、
 * 90 天滑动过期、可单独吊销 —— 取代了原先那枚永不过期又无法吊销的共享
 * PR_CHAT_TOKEN。admin 会话通路保留:宿主面板与 curl 调试仍走它。
 */
export const withPrChatAuth: MiddlewareHandler = async (c, next) => {
  const providedToken = extractBearerToken(c.req.header('authorization') ?? null)

  if (providedToken) {
    let deviceId: string | null = null
    try {
      deviceId = await verifyChatDeviceToken(providedToken)
    } catch (error) {
      console.warn('[pr-chat] 设备令牌校验失败:', (error as Error).message)
    }
    if (deviceId) {
      // 续期是记账,不该拖慢请求也不该让它失败(内部已 catch + 节流)。
      void touchChatDevice(deviceId)
      await next()
      return
    }
  }

  if (!isAuthenticated(c)) return c.json({ error: 'Unauthorized' }, 401)
  await next()
}

/**
 * 健康数据上报:admin 会话、Bearer HEALTH_IMPORT_TOKEN(手机)或 Bearer PR_ADMIN_TOKEN(后台)。
 *
 * Reason: 后台的「手工补一天」由 runPaceFlow-admin 服务端转发过来,带的是管理 token。
 * 只认上报 token 时它每次都被拒;管理 token 权限本来就更大,放行不扩大范围。
 */
export const withHealthImportAuth = tokenOrSessionAuth(
  ['HEALTH_IMPORT_TOKEN', 'PR_ADMIN_TOKEN'],
  'health-import',
  '上报密钥不对或没带。请求头 Authorization 要写成「Bearer 密钥」，Bearer 后面有一个空格。',
)

/**
 * 管理端点:admin 会话 或 Bearer PR_ADMIN_TOKEN。
 *
 * Reason: 管理界面在宿主(runPaceFlow-admin)那边,它是**服务端到服务端**调本仓的
 * 管理 API —— 拿不到本仓的会话 cookie,只认 cookie 的话宿主根本没法接。给它一条
 * 共享 token 通路,浏览器 / curl 直接登录本仓拿 cookie 的老路径同时保留。
 * 未配 PR_ADMIN_TOKEN 时行为与旧版完全一致(只认会话),不影响独立自部署。
 */
export const withAuth = tokenOrSessionAuth(['PR_ADMIN_TOKEN'], 'pr-admin')

/** pr-lore 采集投递:admin 会话 或 Bearer LORE_INGEST_TOKEN(lore webhook 用独立 token,不共用管理 token)。 */
export const withLoreIngestAuth = tokenOrSessionAuth(['LORE_INGEST_TOKEN'], 'lore-ingest')

