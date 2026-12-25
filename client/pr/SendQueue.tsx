import { CloseIcon, Spinner } from './icons'
import type { QueueItem } from './useSendQueue'

interface Props {
  items: QueueItem[]
  paused: boolean
  /** PR 正在回复:这时才能插话 */
  sending: boolean
  steeringId: string | null
  onSteer: (item: QueueItem) => void
  onEdit: (item: QueueItem) => void
  onRemove: (id: string) => void
  onResume: () => void
}

function label({ text, imageUrl, checkupId }: QueueItem): string {
  const kind = checkupId ? '体检报告' : imageUrl ? '图片' : ''
  return [kind, text].filter(Boolean).join(' · ')
}

/** 输入框上面那一条:排着还没发的话。 */
export default function SendQueue({ items, paused, sending, steeringId, onSteer, onEdit, onRemove, onResume }: Props) {
  if (!items.length) return null
  return (
    <div className="pr-queue mb-2 rounded-[14px] pb-1 pl-3 pr-1.5 pt-2" aria-label="排队的消息">
      <div className="flex items-center justify-between gap-3 pr-1.5 text-[11px]" style={{ color: 'var(--pr-text-2)' }}>
        <span>{paused ? `${items.length} 条还没发，先停着` : `${items.length} 条排队中，答完接着发`}</span>
        {paused && <button type="button" onClick={onResume} className="pr-queue-act">{sending ? '答完接着发' : '现在发'}</button>}
      </div>
      <ul className="pr-scroll max-h-[132px] overflow-y-auto">
        {items.map(item => (
          <li key={item.id} className="flex items-center gap-0.5 text-[13px]">
            <span className="min-w-0 flex-1 truncate py-2">{label(item)}</span>
            {/* 图片和报告要单独处理,只能排队 */}
            {sending && item.text && !item.imageUrl && !item.checkupId && (
              <button type="button" onClick={() => onSteer(item)} disabled={steeringId !== null} className="pr-queue-act" title="让 PR 停下手上这句，马上看到（⌘/Ctrl + 回车可直接插话）">
                {steeringId === item.id ? <Spinner size={13} /> : '插话'}
              </button>
            )}
            {!item.checkupId && <button type="button" onClick={() => onEdit(item)} disabled={steeringId === item.id} className="pr-queue-act">改</button>}
            <button type="button" onClick={() => onRemove(item.id)} disabled={steeringId === item.id} className="pr-queue-act" aria-label={`不发了：${label(item)}`}>
              <CloseIcon size={14} />
            </button>
          </li>
        ))}
      </ul>
    </div>
  )
}
