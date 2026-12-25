import { useEffect, useLayoutEffect, useRef, useState, type ChangeEvent, type KeyboardEvent, type ReactNode, type RefObject } from 'react'

import AuthImage from './AuthImage'
import { CameraIcon, CloseIcon, ImageIcon, PlusIcon, ReportIcon, SendIcon, Spinner, StopIcon } from './icons'

interface Props {
  containerRef: RefObject<HTMLDivElement | null>
  textareaRef: RefObject<HTMLTextAreaElement | null>
  input: string
  onInputChange: (value: string) => void
  /** PR 正在回复时发出的默认排队;steer = 直接插话 */
  onSubmit: (steer: boolean) => void
  onStop: () => void
  sending: boolean
  uploading: boolean
  canSend: boolean
  /** 排着还没发的话(见 SendQueue) */
  queue: ReactNode
  /** 令牌失效:整个输入区禁用(再发也只会失败) */
  disabled: boolean
  authError: boolean
  notice: string | null
  pendingImageUrl: string | null
  onClearImage: () => void
  onPickFile: (file: File) => void
  /** 选好体检报告 PDF:传上去就直接发出,不用再点发送 */
  onPickReport: (file: File) => void
  /** 取图要带的设备令牌(见 AuthImage) */
  token: string | null
}

/** 毛玻璃输入区:一体化胶囊(＋附件 · 输入 · 发送),聚焦整体亮 ring。 */
export default function Composer(props: Props) {
  const { containerRef, textareaRef, input, sending, uploading, canSend, disabled, pendingImageUrl } = props
  const [attachOpen, setAttachOpen] = useState(false)
  const fileRef = useRef<HTMLInputElement>(null)
  const cameraRef = useRef<HTMLInputElement>(null)
  const reportRef = useRef<HTMLInputElement>(null)

  // 附件菜单点外即关(容器有 backdrop-filter,fixed 遮罩会被夹在里面,改用全局监听)
  useEffect(() => {
    if (!attachOpen) return
    const close = (e: PointerEvent) => {
      if (!(e.target as HTMLElement | null)?.closest('.pr-attach')) setAttachOpen(false)
    }
    document.addEventListener('pointerdown', close)
    return () => document.removeEventListener('pointerdown', close)
  }, [attachOpen])

  function onKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    // 中文输入法组词中的回车是「确认候选词」,不是发送(isComposing;Safari 旧版用 keyCode 229)
    if (e.nativeEvent.isComposing || e.keyCode === 229) return
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      props.onSubmit(e.metaKey || e.ctrlKey)
    }
  }

  // textarea 随内容自动长高(封顶 128px);发出后清空、把排队的话拿回来改,都会跟着变
  useLayoutEffect(() => {
    const el = textareaRef.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(el.scrollHeight, 128)}px`
  }, [input, textareaRef])

  function pick(e: ChangeEvent<HTMLInputElement>, onPick = props.onPickFile) {
    const f = e.target.files?.[0]
    if (f) onPick(f)
    e.target.value = ''
  }

  return (
    <div ref={containerRef} className="pr-glass absolute inset-x-0 bottom-0 z-20 px-3 pt-2.5" style={{ paddingBottom: 'calc(var(--pr-safe-bottom) + 10px)' }}>
      {props.authError && (
        <div className="pr-pop mb-2 rounded-xl px-3 py-2 text-xs" style={{ background: 'var(--pr-sel)', color: 'var(--pr-text-2)' }}>
          访问已失效(过期或被吊销),去管理端另签一条一次性链接。
        </div>
      )}
      {props.notice && (
        <div className="pr-pop mb-2 rounded-xl px-3 py-2 text-xs" style={{ background: 'var(--pr-danger-bg)', color: 'var(--pr-danger)' }}>
          {props.notice}
        </div>
      )}
      {props.queue}
      <input ref={cameraRef} type="file" accept="image/*" capture="environment" className="hidden" onChange={e => pick(e)} />
      <input ref={fileRef} type="file" accept="image/*" className="hidden" onChange={e => pick(e)} />
      <input ref={reportRef} type="file" accept="application/pdf,.pdf" className="hidden" onChange={e => pick(e, props.onPickReport)} />
      <div className="pr-composer flex flex-col rounded-[14px]">
        {pendingImageUrl && (
          <div className="flex px-3 pt-3">
            <div className="pr-pop relative">
              <AuthImage url={pendingImageUrl} token={props.token} alt="待发送" className="h-16 w-16 rounded-[8px] object-cover" />
              <button type="button" onClick={props.onClearImage} className="pr-tap absolute -right-1.5 -top-1.5 flex h-5 w-5 items-center justify-center rounded-full" style={{ background: 'var(--pr-user-bg)', color: 'var(--pr-user-text)' }} aria-label="移除图片">
                <CloseIcon size={11} />
              </button>
            </div>
          </div>
        )}
        <div className="flex items-end gap-1 p-1.5">
          <div className="pr-attach relative shrink-0">
            <button
              type="button"
              onClick={() => setAttachOpen(open => !open)}
              disabled={uploading || disabled}
              className={`pr-tap pr-plus flex h-[26px] w-[26px] items-center justify-center rounded-[7px] disabled:opacity-40 ${attachOpen ? 'pr-plus-open' : ''}`}
              style={{ color: 'var(--pr-text-2)' }}
              aria-label="添加图片或体检报告"
            >
              {uploading ? <Spinner size={19} /> : <PlusIcon size={20} />}
            </button>
            {attachOpen && (
              <div className="pr-pop pr-menu absolute bottom-11 left-0 flex w-36 flex-col rounded-2xl p-1" style={{ background: 'var(--pr-bg)', border: '1px solid var(--pr-line)', boxShadow: '0 8px 28px rgba(0,0,0,.16)' }}>
                <button type="button" onClick={() => { setAttachOpen(false); cameraRef.current?.click() }} className="pr-tap flex items-center gap-2.5 rounded-xl px-2.5 py-2 text-sm" style={{ color: 'var(--pr-text)' }}>
                  <CameraIcon size={17} className="shrink-0" />拍照
                </button>
                <button type="button" onClick={() => { setAttachOpen(false); fileRef.current?.click() }} className="pr-tap flex items-center gap-2.5 rounded-xl px-2.5 py-2 text-sm" style={{ color: 'var(--pr-text)' }}>
                  <ImageIcon size={17} className="shrink-0" />相册
                </button>
                <button type="button" onClick={() => { setAttachOpen(false); reportRef.current?.click() }} className="pr-tap flex items-center gap-2.5 rounded-xl px-2.5 py-2 text-sm" style={{ color: 'var(--pr-text)' }}>
                  <ReportIcon size={17} className="shrink-0" />体检报告
                </button>
              </div>
            )}
          </div>
          <textarea
            ref={textareaRef}
            value={input}
            onChange={e => props.onInputChange(e.target.value)}
            onKeyDown={onKeyDown}
            rows={1}
            disabled={disabled}
            placeholder={disabled ? '访问已失效' : sending ? '接着说，会排在后面…' : '和 PR 说点什么…'}
            className="pr-input pr-scroll max-h-32 min-h-[30px] flex-1 resize-none bg-transparent px-1.5 py-1 text-[14px] outline-none disabled:opacity-50"
            style={{ color: 'var(--pr-text)' }}
          />
          {/* 回复中:没写字只有停止;写了字,停止让到旁边,主按钮变成发送(排队) */}
          {sending && (
            <button
              type="button"
              onClick={props.onStop}
              className="pr-send flex h-7 w-7 shrink-0 items-center justify-center rounded-[8px]"
              style={canSend ? { color: 'var(--pr-text-2)' } : { background: 'var(--pr-text)', color: 'var(--pr-bg)' }}
              aria-label="停止"
            >
              <StopIcon size={15} />
            </button>
          )}
          {(!sending || canSend) && (
            <button
              type="button"
              onClick={() => props.onSubmit(false)}
              disabled={!canSend}
              className="pr-send flex h-7 w-7 shrink-0 items-center justify-center rounded-[8px]"
              style={{ background: 'var(--pr-text)', color: 'var(--pr-bg)' }}
              aria-label={sending ? '排队发送' : '发送'}
            >
              <SendIcon size={15} />
            </button>
          )}
        </div>
      </div>
    </div>
  )
}
