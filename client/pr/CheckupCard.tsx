import { useCallback, useEffect, useState } from 'react'

import { ApiError, fetchCheckup } from './data'
import { ChevronRightIcon } from './icons'
import type { Checkup, CheckupEntry } from './types'

type State = { kind: 'loading' } | { kind: 'ready'; checkup: Checkup } | { kind: 'gone' } | { kind: 'error' }

/** 参考范围里的长横换成短的,窄屏少占地方。 */
const shortRange = (range: string) => range.replace(/\s*[—―]+\s*/g, '–')

/** 他发来的那份体检报告:先列超出范围的,全部项目点开再看。 */
export default function CheckupCard({ id, onReady }: { id: string; onReady: () => void }) {
  const [state, setState] = useState<State>({ kind: 'loading' })
  const [open, setOpen] = useState(false)

  const load = useCallback(async () => {
    setState({ kind: 'loading' })
    try {
      setState({ kind: 'ready', checkup: await fetchCheckup(id) })
    } catch (error) {
      setState({ kind: error instanceof ApiError && error.status === 404 ? 'gone' : 'error' })
    }
  }, [id])

  useEffect(() => {
    void load()
  }, [load])

  // Reason: 卡片比「读取中」那一行高很多,本来停在最底下的话,撑高以后要重新贴底,不然最新的回复会被顶出屏幕
  useEffect(() => {
    if (state.kind === 'ready') onReady()
  }, [state.kind, onReady])

  if (state.kind !== 'ready') {
    return (
      <div className="flex items-center gap-2 px-3 py-2.5 text-[13px]" style={{ color: 'var(--pr-text-2)' }}>
        {state.kind === 'loading' && '体检报告读取中…'}
        {state.kind === 'gone' && '体检报告（已删除）'}
        {state.kind === 'error' && (
          <>
            <span>体检报告没加载出来</span>
            <button type="button" onClick={() => void load()} className="pr-tap rounded-full px-2 py-0.5 text-[12px]" style={{ border: '1px solid var(--pr-line-strong)' }}>
              重试
            </button>
          </>
        )}
      </div>
    )
  }

  const { checkup } = state
  const off = checkup.outOfRange
  return (
    <div className="px-3 pb-1 pt-3">
      <div className="flex items-baseline justify-between gap-3">
        <span className="text-[14px] font-medium">体检报告</span>
        <span className="pr-num text-[12px]" style={{ color: 'var(--pr-text-2)' }}>{checkup.date ?? '日期没读到'}</span>
      </div>
      <div className="mt-0.5 text-[12px]" style={{ color: 'var(--pr-text-2)' }}>
        {checkup.unread ? '读到' : '共'} {checkup.total} 项，{off.length ? `${off.length} 项数值超出参考范围` : '数值都在参考范围内'}
      </div>
      {checkup.unread && (
        <div className="mt-2 rounded-lg px-2.5 py-2 text-[12px] leading-[1.6]" style={{ color: 'var(--pr-danger)', background: 'var(--pr-danger-bg)' }}>
          {checkup.unread}可能有项目没读到，请对照原件
        </div>
      )}

      {off.length > 0 && <div className="mt-2">{off.map(item => <ItemRow key={item.name} item={item} />)}</div>}

      {checkup.conclusions.length > 0 && (
        <div className="mt-2 text-[12px] leading-[1.7]" style={{ color: 'var(--pr-text-2)' }}>
          报告列出的：{checkup.conclusions.join('、')}
        </div>
      )}

      {/* 80 多项全摊开有好几屏长,先只列科室,点哪个看哪个 */}
      {open && (
        <div className="mt-2">
          {checkup.sections.map(section => <Section key={section.name} section={section} />)}
        </div>
      )}

      <button
        type="button"
        onClick={() => setOpen(value => !value)}
        aria-expanded={open}
        className="mt-1 block w-full py-2 text-left text-[12px]"
        style={{ color: 'var(--pr-text-2)', textDecoration: 'underline', textUnderlineOffset: 3 }}
      >
        {open ? '收起' : `看全部 ${checkup.total} 项`}
      </button>
    </div>
  )
}

function Section({ section }: { section: Checkup['sections'][number] }) {
  const off = section.items.filter(item => item.note).length
  return (
    <details className="pr-fold" style={{ borderTop: '1px solid var(--pr-line-strong)' }}>
      <summary className="flex items-center gap-2 py-2.5 text-[13px]">
        <span className="min-w-0 flex-1 truncate">{section.name}</span>
        <span className="pr-num shrink-0 text-[12px]" style={{ color: 'var(--pr-text-2)' }}>
          {section.items.length + section.findings.length} 项{off > 0 && `，${off} 项超出`}
        </span>
        <ChevronRightIcon size={13} className="pr-fold-mark shrink-0" />
      </summary>
      <div className="pb-1 pl-3">
        {section.items.map((item, index) => <ItemRow key={`${item.name}-${index}`} item={item} />)}
        {section.findings.map((note, index) => (
          <div key={`${note.name}-${index}`} className="py-2 text-[13px] leading-[1.6]" style={{ borderTop: '1px solid var(--pr-line-strong)' }}>
            {note.name}
            <div className="text-[12px]" style={{ color: 'var(--pr-text-2)' }}>{note.text}</div>
          </div>
        ))}
      </div>
    </details>
  )
}

function ItemRow({ item }: { item: CheckupEntry }) {
  return (
    <div className="flex items-baseline gap-3 py-2 text-[13px]" style={{ borderTop: '1px solid var(--pr-line-strong)' }}>
      <div className="min-w-0 flex-1 break-words">
        {item.name}
        {item.note && (
          <div className="text-[12px]" style={{ color: item.serious ? 'var(--pr-danger)' : 'var(--pr-text-2)' }}>{item.note}</div>
        )}
      </div>
      <div className="pr-num shrink-0 text-right">
        {item.value}
        {item.unit && <span className="ml-1 text-[11px]" style={{ color: 'var(--pr-text-2)' }}>{item.unit}</span>}
        {item.range && <div className="text-[11px]" style={{ color: 'var(--pr-text-2)' }}>参考 {shortRange(item.range)}</div>}
      </div>
    </div>
  )
}
