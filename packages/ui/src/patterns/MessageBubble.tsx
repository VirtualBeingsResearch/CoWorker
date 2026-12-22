import { useEffect, useRef, useState, type ReactNode } from 'react'
import { IconButton } from '../primitives/IconButton.js'
import type { MessageMention } from './chatMarkdown.js'
import { ChatMessageContent } from './ChatMessageContent.js'
import css from './MessageBubble.module.css'

export type MessageBubbleProps = {
  className?: string
  surfaceClassName?: string
  contentClassName?: string
  align?: 'start' | 'end'
  text: string
  header?: ReactNode
  quote?: ReactNode
  attachments?: ReactNode
  footer?: ReactNode
  mentions?: readonly MessageMention[]
  mentionAll?: boolean
  hideEmpty?: boolean
  copyLabel?: string
  copiedLabel?: string
  copyCodeLabel?: string
  copiedCodeLabel?: string
  onCopy?: (text: string) => void
}

function CopyGlyph() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <rect
        x="5.5"
        y="5.5"
        width="8"
        height="8"
        rx="1.5"
        stroke="currentColor"
        strokeWidth="1.35"
      />
      <path
        d="M10.5 5.5V3.75A1.25 1.25 0 0 0 9.25 2.5h-5.5A1.25 1.25 0 0 0 2.5 3.75v5.5A1.25 1.25 0 0 0 3.75 10.5H5.5"
        stroke="currentColor"
        strokeWidth="1.35"
        strokeLinecap="round"
      />
    </svg>
  )
}

function CheckGlyph() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M3.5 8.5 6.5 11.5 12.5 4.5"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}

export function MessageBubble({
  className,
  surfaceClassName,
  contentClassName,
  align = 'start',
  text,
  header,
  quote,
  attachments,
  footer,
  mentions,
  mentionAll,
  hideEmpty,
  copyLabel,
  copiedLabel,
  copyCodeLabel,
  copiedCodeLabel,
  onCopy,
}: MessageBubbleProps) {
  const [copied, setCopied] = useState(false)
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current)
    }
  }, [])

  const hasText = Boolean(text)
  if (hideEmpty && !hasText && !header && !quote && !attachments && !footer) {
    return null
  }

  const handleCopy = () => {
    if (onCopy) {
      onCopy(text)
    } else if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(text).catch(() => {})
    }
    setCopied(true)
    if (timerRef.current) clearTimeout(timerRef.current)
    timerRef.current = setTimeout(() => setCopied(false), 1600)
  }

  const showCopy = Boolean(copyLabel && hasText)
  const activeCopyLabel = copied ? (copiedLabel ?? copyLabel) : copyLabel
  const body = (
    <>
      {quote}
      {hasText && (
        <ChatMessageContent
          text={text}
          className={contentClassName}
          mentions={mentions}
          mentionAll={mentionAll}
          copyCodeLabel={copyCodeLabel}
          copiedCodeLabel={copiedCodeLabel}
        />
      )}
      {attachments}
    </>
  )
  const copyControl =
    showCopy && activeCopyLabel ? (
      <span className={css.copyAction} data-copied={copied || undefined}>
        <IconButton
          type="button"
          variant="ghost"
          size="sm"
          className={css.copyButton}
          data-copied={copied || undefined}
          aria-label={activeCopyLabel}
          title={activeCopyLabel}
          onClick={handleCopy}
        >
          {copied ? <CheckGlyph /> : <CopyGlyph />}
        </IconButton>
      </span>
    ) : null

  return (
    <article
      className={[css.bubble, className].filter(Boolean).join(' ')}
      data-cw-message-bubble="true"
      data-align={align}
    >
      {header}
      {surfaceClassName ? (
        <div className={[css.surface, surfaceClassName].join(' ')}>{body}</div>
      ) : (
        body
      )}
      {(footer || copyControl) && (
        <div className={css.footer}>
          {align === 'end' ? (
            <>
              {copyControl}
              {footer}
            </>
          ) : (
            <>
              {footer}
              {copyControl}
            </>
          )}
        </div>
      )}
    </article>
  )
}
