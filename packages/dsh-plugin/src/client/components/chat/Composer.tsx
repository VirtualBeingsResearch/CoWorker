import * as React from 'react'
import {
  IconCloseOutlineRegular,
  IconPaperclipOutlineRegular,
  IconSendOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { HumanRoomMessage } from '../../imViews.js'
import { Button, ErrorBanner, IconButton } from '../ui.js'
import { canPost, scope, failureText, uploadFile } from './receipts.js'
import { quotePreview, type RoomPanelProps } from './roomPanels.js'

export function Composer({
  room,
  call,
  t,
  refresh,
  root,
  quote,
  clearQuote,
}: RoomPanelProps & {
  root?: HumanRoomMessage
  quote?: HumanRoomMessage | undefined
  clearQuote?: () => void
}): React.ReactElement {
  const [draft, setDraft] = React.useState(''),
    [files, setFiles] = React.useState<File[]>([]),
    [busy, setBusy] = React.useState(false),
    [error, setError] = React.useState(''),
    [status, setStatus] = React.useState('')
  const pending = React.useRef(false),
    retryId = React.useRef(''),
    picker = React.useRef<HTMLInputElement>(null)
  const reset = () => {
    retryId.current = ''
    setStatus('')
    setError('')
  }
  const input = (value: string) => {
    reset()
    setDraft(value)
  }
  const allowed = canPost(room, !!root) && !root?.recalled_at
  const mention = /@([^\s@]*)$/u.exec(draft)
  const send = async () => {
    if (pending.current || !allowed || (!draft.trim() && !files.length)) return
    pending.current = true
    setBusy(true)
    setError('')
    setStatus('stage.sending')
    const clientId = (retryId.current ||= crypto.randomUUID())
    try {
      const manifests: unknown[] = []
      for (const file of files) manifests.push(await uploadFile(room, call, file))
      const mentions = room.members
        .filter((m) => draft.split(/\s+/u).includes('@' + m.member_id))
        .map((m) => m.member_id)
      await call('im.sendMessage', {
        ...scope(room),
        client_msg_id: clientId,
        content: draft.trim(),
        mentions,
        mention_all: draft.split(/\s+/u).includes('@all'),
        attachments: manifests,
        ...(quote && !quote.recalled_at ? { reply_to_id: quote.message_id } : {}),
        ...(root ? { thread_root_id: root.message_id } : {}),
      })
    } catch (e) {
      setStatus('chat.sendFailed')
      setError(failureText(e))
      setBusy(false)
      pending.current = false
      return
    }
    retryId.current = ''
    setDraft('')
    setFiles([])
    clearQuote?.()
    setStatus('stage.sent')
    setBusy(false)
    pending.current = false
    try {
      await refresh()
    } catch (e) {
      setError(failureText(e))
    }
  }
  if (!allowed) return <p role="note">{t('chat.readOnly')}</p>
  return (
    <section className="cw-composer" style={{ padding: 8 }}>
      {quote && (
        <div className="cw-composer-quote">
          <span className="cw-composer-quote-label">{t('chat.quoteReply')}</span>
          <span className="cw-composer-quote-text">{quotePreview(quote, t)}</span>
          <IconButton title={t('common.cancel')} onClick={clearQuote}>
            <IconCloseOutlineRegular size={12} />
          </IconButton>
        </div>
      )}
      <textarea
        aria-label={t('room.placeholder')}
        disabled={busy}
        value={draft}
        rows={2}
        placeholder={t(root ? 'chat.threadPlaceholder' : 'room.placeholder')}
        onChange={(e) => input(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault()
            void send()
          }
        }}
      />
      {mention && (
        <div className="cw-composer-mentions">
          {['all', ...room.members.map((m) => m.member_id)]
            .filter((s) => s.toLowerCase().includes(mention[1]?.toLowerCase() ?? ''))
            .slice(0, 8)
            .map((s) => {
              const label =
                s === 'all' ? '@all' : `@${room.members.find((m) => m.member_id === s)?.actor || s}`
              return (
                <Button
                  small
                  variant="ghost"
                  key={s}
                  title={s === 'all' ? undefined : s}
                  onClick={() => input(draft.slice(0, mention.index) + '@' + s + ' ')}
                >
                  {label}
                </Button>
              )
            })}
        </div>
      )}
      {files.length > 0 && (
        <div className="cw-composer-chips">
          {files.map((file, i) => (
            <Button
              small
              disabled={busy}
              title={t('chat.removeAttachment')}
              key={i}
              onClick={() => {
                reset()
                setFiles((all) => all.filter((_, idx) => idx !== i))
              }}
            >
              {file.name} ×
            </Button>
          ))}
        </div>
      )}
      <input
        ref={picker}
        hidden
        type="file"
        multiple
        disabled={busy}
        onChange={(e) => {
          const added = Array.from(e.target.files ?? [])
          e.target.value = ''
          reset()
          if (added.some((f) => f.size > Math.min(10 * 1024 * 1024, room.max_attachment_bytes))) {
            setError(t('stage.fileLimit'))
            return
          }
          setFiles((all) => [...all, ...added])
        }}
      />
      <div className="cw-composer-toolbar">
        <Button
          small
          variant="ghost"
          disabled={busy}
          icon={<IconPaperclipOutlineRegular size={14} />}
          onClick={() => picker.current?.click()}
        >
          {t('chat.attach')}
        </Button>
        <span className="cw-composer-spacer" />
        {status && (
          <small className="cw-composer-status" role="status">
            {t(status)}
          </small>
        )}
        <Button
          small
          primary
          disabled={busy || (!draft.trim() && !files.length)}
          icon={<IconSendOutlineRegular size={14} />}
          onClick={() => void send()}
        >
          {t('chat.send')}
        </Button>
      </div>
      {error && <ErrorBanner message={error} />}
    </section>
  )
}
