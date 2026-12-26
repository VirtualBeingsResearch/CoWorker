import { useEffect, useRef, useState } from 'react'
import { Button, type ButtonProps } from '../primitives/Button.js'
import { Check, Close, Copy } from '../icons/index.js'
import css from './CopyButton.module.css'

export type CopyButtonProps = {
  /** Static text or a lazy/pull accessor resolved at copy time. */
  value: string | (() => string | Promise<string>)
  title?: string
  /** Idle label; also the accessible name. */
  label: string
  copiedLabel: string
  copyingLabel?: string
  failedLabel?: string
  /** Renders as an icon-only button instead of a labelled one. */
  iconOnly?: boolean
  variant?: ButtonProps['variant']
  size?: ButtonProps['size']
  disabled?: boolean
  resetDelayMs?: number
  onCopied?: () => void
  onError?: (error: unknown) => void
  className?: string
}

type CopyState = 'idle' | 'copying' | 'copied' | 'failed'

async function writeClipboard(value: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(value)
    return
  } catch (error) {
    // Insecure contexts expose no async clipboard; fall back before failing.
    const document = globalThis.document
    if (!document) throw error
    const textarea = document.createElement('textarea')
    textarea.value = value
    textarea.setAttribute('readonly', '')
    textarea.style.position = 'fixed'
    textarea.style.opacity = '0'
    document.body.appendChild(textarea)
    textarea.select()
    const copied = document.execCommand('copy')
    document.body.removeChild(textarea)
    if (!copied) throw error
  }
}

/** A button that copies a value and reports the outcome in its own label. */
export function CopyButton({
  value,
  title,
  label,
  copiedLabel,
  copyingLabel,
  failedLabel,
  iconOnly,
  variant = 'outline',
  size = 'sm',
  disabled,
  resetDelayMs = 1600,
  onCopied,
  onError,
  className,
}: CopyButtonProps) {
  const [state, setState] = useState<CopyState>('idle')
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  useEffect(() => () => clearTimeout(timer.current), [])

  const copy = async () => {
    clearTimeout(timer.current)
    setState('copying')
    try {
      const resolved = typeof value === 'function' ? await value() : value
      await writeClipboard(resolved)
      setState('copied')
      onCopied?.()
      timer.current = setTimeout(() => setState('idle'), resetDelayMs)
    } catch (error) {
      setState('failed')
      onError?.(error)
      timer.current = setTimeout(() => setState('idle'), resetDelayMs)
    }
  }

  const idleIcon = iconOnly ? <Copy /> : null
  const stateIcon = state === 'copied' ? <Check /> : state === 'failed' ? <Close /> : idleIcon
  const text =
    state === 'copying'
      ? (copyingLabel ?? label)
      : state === 'copied'
        ? copiedLabel
        : state === 'failed'
          ? (failedLabel ?? label)
          : label
  return (
    <Button
      type="button"
      title={title}
      variant={variant}
      size={size}
      disabled={disabled || state === 'copying'}
      aria-label={iconOnly ? text : undefined}
      className={[iconOnly ? css.icon : '', className].filter(Boolean).join(' ') || undefined}
      onClick={() => void copy()}
    >
      {iconOnly ? stateIcon : text}
    </Button>
  )
}
