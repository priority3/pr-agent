import { REDEEM_MESSAGES, type RedeemError } from './session'
import { PrThemeStyle } from './theme'

/** 没有访问令牌时的整屏提示:区分「链接用过了」「网络不通」「根本没带链接」。 */
export default function EntryGate({ error }: { error: RedeemError | null }) {
  return (
    <div className="pr flex h-[100dvh] items-center justify-center p-6 text-center" style={{ background: 'var(--pr-bg)', color: 'var(--pr-text-2)' }}>
      <PrThemeStyle />
      <div>
        <div className="pr-breath mx-auto mb-4 flex h-16 w-16 items-center justify-center rounded-full" style={{ background: '#fff', border: '1px solid var(--pr-line-strong)' }}>
          <img src="/pr-logo.png" alt="RunPaceFlow" className="h-10 w-10" />
        </div>
        <p className="pr-rise text-sm" style={{ color: 'var(--pr-text)' }}>
          {error ? REDEEM_MESSAGES[error] : '请用管理端生成的一次性链接进入。'}
        </p>
        <p className="pr-rise mt-1.5 text-xs" style={{ color: 'var(--pr-muted)', animationDelay: '80ms' }}>
          {error ? '(链接一次有效)' : '(缺少访问令牌)'}
        </p>
      </div>
    </div>
  )
}
