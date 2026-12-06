import * as React from 'react'
import { Button } from '../ui.js'
import { object, failureText } from './receipts.js'
import type { RoomPanelProps } from './roomPanels.js'

/** Never navigate to sender URLs or embed active document types from an attachment. */
export function MediaPreviewPanel({
  room,
  call,
  t,
  attachment,
}: RoomPanelProps & { attachment: unknown }): React.ReactElement {
  const manifest = object(attachment),
    name = String(manifest['filename'] || t('chat.attachment')),
    mime = String(manifest['media_type'] || 'application/octet-stream')
  const [url, setUrl] = React.useState(''),
    [error, setError] = React.useState(''),
    [generation, retry] = React.useReducer((n) => n + 1, 0)
  const { room_id, host_node_id, actor } = room
  React.useEffect(() => {
    let disposed = false,
      created = ''
    setUrl('')
    setError('')
    void (async () => {
      const result = object(
        await call('im.readAttachment', { room_id, host_node_id, actor, manifest: attachment }),
      )
      if (disposed) return
      const data = result['data_base64']
      if (typeof data !== 'string') throw new Error(t('chat.previewUnavailable'))
      const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0))
      created = URL.createObjectURL(new Blob([bytes], { type: mime }))
      setUrl(created)
    })().catch((e) => {
      if (!disposed) setError(failureText(e))
    })
    return () => {
      disposed = true
      if (created) URL.revokeObjectURL(created)
    }
  }, [attachment, call, generation, room_id, host_node_id, actor, mime, t])
  return (
    <section style={{ padding: 8 }}>
      <h4>{name}</h4>
      {error ? (
        <div role="alert">
          {error} <Button onClick={retry}>{t('common.retry')}</Button>
        </div>
      ) : !url ? (
        <p>{t('common.loading')}</p>
      ) : (
        <>
          {/^image\/(png|jpeg|gif|webp|avif)$/i.test(mime) ? (
            <img src={url} alt={name} style={{ maxWidth: '100%' }} />
          ) : mime.startsWith('video/') ? (
            <video src={url} controls style={{ maxWidth: '100%' }} />
          ) : mime.startsWith('audio/') ? (
            <audio src={url} controls />
          ) : (
            <p>{t('chat.previewNoInline')}</p>
          )}
          <a href={url} download={name}>
            {t('chat.download')}
          </a>
        </>
      )}
    </section>
  )
}
