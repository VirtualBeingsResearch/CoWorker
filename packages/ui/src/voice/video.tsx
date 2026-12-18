import { Button } from '../primitives/index.js'
import { voiceClass } from './classes.js'
import { useEffect, useRef, useState } from 'react'

export function VideoTrack({
  stream,
  label,
  t,
}: {
  stream: MediaStream
  label: string
  t: (key: 'voice.pipEnter' | 'voice.pipExit' | 'voice.pipFailed') => string
}) {
  const video = useRef<HTMLVideoElement>(null)
  const pending = useRef(false)
  const [ready, setReady] = useState(false)
  const [inPip, setInPip] = useState(false)
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const canUsePip =
    typeof document !== 'undefined' &&
    document.pictureInPictureEnabled &&
    typeof HTMLVideoElement.prototype.requestPictureInPicture === 'function' &&
    typeof document.exitPictureInPicture === 'function'

  useEffect(() => {
    const element = video.current
    if (!element) return
    const listeners = new AbortController()
    const { signal } = listeners
    const readyForPip = () =>
      setReady(element.readyState >= HTMLMediaElement.HAVE_METADATA && element.videoWidth > 0)
    const updatePip = () => setInPip(document.pictureInPictureElement === element)
    element.addEventListener('loadedmetadata', readyForPip, { signal })
    element.addEventListener('resize', readyForPip, { signal })
    element.addEventListener('emptied', readyForPip, { signal })
    element.addEventListener('enterpictureinpicture', updatePip, { signal })
    element.addEventListener('leavepictureinpicture', updatePip, { signal })
    element.srcObject = stream
    readyForPip()
    updatePip()
    return () => {
      listeners.abort()
      closePip(element)
      element.srcObject = null
    }
  }, [stream])

  async function togglePip() {
    const element = video.current
    if (!element || !canUsePip || pending.current) return
    pending.current = true
    setBusy(true)
    setFailed(false)
    try {
      if (document.pictureInPictureElement === element) await document.exitPictureInPicture()
      else {
        // Chromium requires transient activation. Make the request in the click handler.
        await element.requestPictureInPicture()
        if (video.current !== element || element.srcObject !== stream) closePip(element)
      }
    } catch {
      if (video.current === element && element.srcObject === stream) setFailed(true)
    } finally {
      pending.current = false
      if (video.current === element) setBusy(false)
    }
  }

  return (
    <figure className={voiceClass('cwim-voice-video')}>
      <video ref={video} autoPlay playsInline muted controls aria-label={label} />
      <figcaption>
        <span>{label}</span>
        {canUsePip && (
          <Button disabled={busy || (!inPip && !ready)} onClick={() => void togglePip()}>
            {t(inPip ? 'voice.pipExit' : 'voice.pipEnter')}
          </Button>
        )}
      </figcaption>
      {failed && (
        <p className={voiceClass('cwim-voice-error')} role="status">
          {t('voice.pipFailed')}
        </p>
      )}
    </figure>
  )
}

function closePip(element: HTMLVideoElement): void {
  if (document.pictureInPictureElement === element)
    void document.exitPictureInPicture().catch(() => undefined)
}
