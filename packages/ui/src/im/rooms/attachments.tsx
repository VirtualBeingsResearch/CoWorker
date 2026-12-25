import { roomClass } from './classes.js'
import { AttachmentItem, AttachmentStrip } from '../../patterns/index.js'
import { Button } from '../../primitives/index.js'
import { useEffect, useRef, useState } from 'react'
import type { Translate } from '../model.js'
import type { AttachmentRef } from './types.js'

export function RoomAttachments({
  roomId,
  hostNodeId,
  seq,
  attachments,
  t,
  downloadPath,
}: {
  roomId: string
  hostNodeId: string
  seq: number
  attachments: readonly AttachmentRef[]
  t: Translate
  downloadPath: string
}) {
  return (
    <AttachmentStrip className={roomClass('cwim-files')}>
      {attachments.map((attachment) => {
        const query = new URLSearchParams({
          roomId,
          hostNodeId,
          seq: String(seq),
          attachmentId: attachment.attachmentId,
        })
        const url = `${downloadPath}?${query}`
        return <AttachmentDownload key={url} attachment={attachment} url={url} t={t} />
      })}
    </AttachmentStrip>
  )
}

export function DmAttachments({
  peerNodeId,
  actorId,
  messageId,
  attachments,
  t,
  downloadPath,
}: {
  peerNodeId: string
  actorId: string
  messageId: string
  attachments: readonly AttachmentRef[]
  t: Translate
  downloadPath: string
}) {
  return (
    <AttachmentStrip className={roomClass('cwim-files')}>
      {attachments.map((attachment) => {
        const query = new URLSearchParams({
          peerNodeId,
          actorId,
          messageId,
          attachmentId: attachment.attachmentId,
        })
        const url = `${downloadPath}?${query}`
        return <AttachmentDownload key={url} attachment={attachment} url={url} t={t} />
      })}
    </AttachmentStrip>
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
    <AttachmentItem className={roomClass('cwr-stack')}>
      <span>
        <bdi>{attachment.filename}</bdi>{' '}
        <span className={roomClass('cwim-muted')}>{Math.ceil(attachment.size / 1024)} KiB</span>
      </span>
      {(state === 'active' || state === 'paused') && (
        <progress aria-label={t('attachment.progress')} value={bytes} max={attachment.size || 1} />
      )}
      <div className={roomClass('cwim-compose-footer')}>
        {state === 'ready' && (
          <a href={download} download={attachment.filename}>
            {t('attachment.save')}
          </a>
        )}
        {state !== 'ready' && state !== 'active' && (
          <Button onClick={() => void start()}>
            {t(
              state === 'paused' || state === 'error' ? 'attachment.resume' : 'attachment.download',
            )}
          </Button>
        )}
        {state === 'active' && <Button onClick={() => stop(true)}>{t('attachment.pause')}</Button>}
        {(state === 'active' || state === 'paused') && (
          <Button onClick={() => stop(false)}>{t('attachment.cancel')}</Button>
        )}
      </div>
      {state === 'error' && (
        <span role="alert" className={roomClass('cwim-error')}>
          {t('attachment.downloadFailed')}
        </span>
      )}
    </AttachmentItem>
  )
}
