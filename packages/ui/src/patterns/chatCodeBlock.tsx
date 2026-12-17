import { useEffect, useRef, useState } from 'react'
import { Button } from '../primitives/Button.js'
import css from './ChatMessageContent.module.css'

export function ChatCodeBlock({
  lang,
  text,
  copyCodeLabel,
  copiedCodeLabel,
  onCopyCode,
}: {
  lang: string
  text: string
  copyCodeLabel: string
  copiedCodeLabel: string
  onCopyCode?: (code: string) => void
}) {
  const [copied, setCopied] = useState(false)
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current)
    }
  }, [])

  const copy = () => {
    if (onCopyCode) {
      onCopyCode(text)
    } else if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(text).catch(() => {})
    }
    setCopied(true)
    if (timerRef.current) clearTimeout(timerRef.current)
    timerRef.current = setTimeout(() => setCopied(false), 1600)
  }

  return (
    <div className={css.codeBlock}>
      <div className={css.codeHead}>
        <span className={css.codeLang}>{lang || 'text'}</span>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className={css.codeCopy}
          aria-label={copied ? copiedCodeLabel : copyCodeLabel}
          onClick={copy}
        >
          {copied ? copiedCodeLabel : copyCodeLabel}
        </Button>
      </div>
      <pre className={css.codePre} tabIndex={0}>
        <code>{text}</code>
      </pre>
    </div>
  )
}
