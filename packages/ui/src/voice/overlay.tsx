import { useEffect, useRef, useState } from 'react'
import { voiceClass } from './classes.js'
import { updateTextPreview, type VisibleMessage, type VoiceTextOverlayInput } from './model.js'

export function VoiceTextOverlay({
  input,
  label,
}: {
  input?: VoiceTextOverlayInput
  label: string
}) {
  const watermark = useRef<number | undefined>(undefined)
  const [visible, setVisible] = useState<VisibleMessage[]>([])
  const hidden = input?.hidden ?? false
  const messages = input?.messages

  useEffect(() => {
    const before = watermark.current
    if (!messages) {
      watermark.current = undefined
      setVisible([])
      return
    }
    watermark.current = messages.reduce((max, message) => Math.max(max, message.seq), before ?? 0)
    const now = performance.now()
    setVisible((current) => updateTextPreview(current, before, messages, hidden, now))
  }, [hidden, messages])

  const nextExpiry = visible.reduce((next, message) => Math.min(next, message.expiresAt), Infinity)
  useEffect(() => {
    if (!hidden || nextExpiry === Infinity) return
    const timer = setTimeout(
      () => {
        const now = performance.now()
        setVisible((current) => current.filter(({ expiresAt }) => expiresAt > now))
      },
      Math.max(0, Math.ceil(nextExpiry - performance.now())),
    )
    return () => clearTimeout(timer)
  }, [hidden, nextExpiry])

  if (!hidden) return null
  return (
    <div className={voiceClass('cwim-voice-overlay')} role="log" aria-label={label}>
      {visible.map(({ id, author, text }) => (
        <div key={id} className={voiceClass('cwim-voice-overlay-message')}>
          <bdi>{author}</bdi>
          <p dir="auto">{text}</p>
        </div>
      ))}
    </div>
  )
}
