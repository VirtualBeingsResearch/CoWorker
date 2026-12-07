import { useEffect, useRef, useState } from 'react'
import { MAX_ROOM_FILE_BYTES, ROOM_DOWNLOAD_PATH, ROOM_UPLOAD_PATH } from '../wire.js'
import type { AttachmentRef, RoomsPanelProps } from './rooms/types.js'
import type { Translate } from './index.js'

export const uploadRoomAttachment: NonNullable<RoomsPanelProps['uploadAttachment']> = async ({
  roomId,
  hostNodeId,
  file,
  signal,
}) => {
  if (file.size < 1 || file.size > MAX_ROOM_FILE_BYTES) throw new Error('file_size')
  const query = new URLSearchParams({ roomId, hostNodeId, filename: file.name, mime: file.type })
  const response = await fetch(`${ROOM_UPLOAD_PATH.slice(1)}?${query}`, {
    method: 'POST',
    body: file,
    signal: AbortSignal.any([signal, AbortSignal.timeout(60_000)]),
  })
  if (!response.ok) throw new Error('upload_failed')
  const data: unknown = await response.json()
  if (
    !data ||
    typeof data !== 'object' ||
    !('attachment_id' in data) ||
    typeof data.attachment_id !== 'string'
  )
    throw new Error('invalid_upload_response')
  return { attachmentId: data.attachment_id }
}

export function RoomAttachments({
  roomId,
  hostNodeId,
  seq,
  attachments,
  t,
}: Parameters<NonNullable<RoomsPanelProps['renderAttachments']>>[0] & { t: Translate }) {
  return (
    <ul className="cwim-files">
      {attachments.map((attachment) => {
        const query = new URLSearchParams({
          roomId,
          hostNodeId,
          seq: String(seq),
          attachmentId: attachment.attachmentId,
        })
        const url = `${ROOM_DOWNLOAD_PATH.slice(1)}?${query}`
        return <AttachmentDownload key={url} attachment={attachment} url={url} t={t} />
      })}
    </ul>
  )
}

function AttachmentDownload({
  attachment,
  url,
  t,
}: {
  attachment: AttachmentRef
  url: string
  t: Translate
}) {
  const [state, setState] = useState<'idle' | 'active' | 'paused' | 'error' | 'ready'>('idle')
  const [bytes, setBytes] = useState(0)
  const [download, setDownload] = useState('')
  const active = useRef<AbortController | undefined>(undefined)
  useEffect(() => () => active.current?.abort(), [])
  useEffect(
    () => () => {
      if (download) URL.revokeObjectURL(download)
    },
    [download],
  )

  function stop(pause: boolean) {
    active.current?.abort()
    active.current = undefined
    if (!pause) setBytes(0)
    setState(pause ? 'paused' : 'idle')
  }

  async function start() {
    if (active.current) return
    const controller = new AbortController()
    active.current = controller
    setState('active')
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(90_000)])
    let busy = false
    const refresh = async () => {
      if (busy || signal.aborted) return
      busy = true
      try {
        const response = await fetch(`${url}&progress=1`, { signal })
        if (!response.ok) return
        const data = (await response.json()) as { cachedBytes?: unknown; size?: unknown }
        if (
          !signal.aborted &&
          data.size === attachment.size &&
          typeof data.cachedBytes === 'number'
        ) {
          setBytes(Math.max(0, Math.min(data.cachedBytes, attachment.size)))
        }
      } catch {
        /* Download owns the error state. */
      } finally {
        busy = false
      }
    }
    void refresh()
    const timer = window.setInterval(() => void refresh(), 750)
    try {
      const response = await fetch(url, { signal })
      if (!response.ok) throw new Error('download_failed')
      const file = await response.blob()
      if (signal.aborted || file.size !== attachment.size) throw new Error('download_failed')
      setDownload(URL.createObjectURL(file.slice(0, file.size, 'application/octet-stream')))
      setBytes(file.size)
      setState('ready')
    } catch {
      if (!controller.signal.aborted) setState('error')
    } finally {
      window.clearInterval(timer)
      if (active.current === controller) active.current = undefined
      controller.abort()
    }
  }

  return (
    <li className="cwr-stack">
      <span>
        <bdi>{attachment.filename}</bdi>{' '}
        <span className="cwim-muted">{Math.ceil(attachment.size / 1024)} KiB</span>
      </span>
      {(state === 'active' || state === 'paused') && (
        <progress aria-label={t('attachment.progress')} value={bytes} max={attachment.size || 1} />
      )}
      <div className="cwim-compose-footer">
        {state === 'ready' && (
          <a href={download} download={attachment.filename}>
            {t('attachment.save')}
          </a>
        )}
        {state !== 'ready' && state !== 'active' && (
          <button className="cwim-button" type="button" onClick={() => void start()}>
            {t(
              state === 'paused' || state === 'error' ? 'attachment.resume' : 'attachment.download',
            )}
          </button>
        )}
        {state === 'active' && (
          <button className="cwim-button" type="button" onClick={() => stop(true)}>
            {t('attachment.pause')}
          </button>
        )}
        {(state === 'active' || state === 'paused') && (
          <button className="cwim-button" type="button" onClick={() => stop(false)}>
            {t('attachment.cancel')}
          </button>
        )}
      </div>
      {state === 'error' && (
        <span role="alert" className="cwim-error">
          {t('attachment.downloadFailed')}
        </span>
      )}
    </li>
  )
}
