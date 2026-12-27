import { useEffect, useRef, useState } from 'react'
import { Button, type ButtonProps } from '../primitives/Button.js'
import { IconButton } from '../primitives/IconButton.js'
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

async function writeClipboard(value: string, host?: HTMLElement | null): Promise<void> {
  try {
    await navigator.clipboard.writeText(value)
    return
  } catch (error) {
    // Insecure contexts expose no async clipboard; fall back before failing.
    // Mount inside an open modal dialog when present so top-layer inertness
    // does not block selecting the temporary textarea.
    const document = host?.ownerDocument ?? globalThis.document
    if (!document) throw error
    const mount = host?.closest('dialog[open]') ?? document.body
    const textarea = document.createElement('textarea')
    textarea.value = value
    textarea.setAttribute('readonly', '')
    textarea.style.position = 'fixed'
    textarea.style.opacity = '0'
    mount.appendChild(textarea)
    textarea.select()
    const copied = document.execCommand('copy')
    mount.removeChild(textarea)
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
  const buttonRef = useRef<HTMLButtonElement>(null)
  const mounted = useRef(true)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      clearTimeout(timer.current)
    }
  }, [])

  const copy = async () => {
    clearTimeout(timer.current)
    setState('copying')
    try {
      const resolved = typeof value === 'function' ? await value() : value
      await writeClipboard(resolved, buttonRef.current)
      if (!mounted.current) return
      setState('copied')
      onCopied?.()
      timer.current = setTimeout(() => {
        if (mounted.current) setState('idle')
      }, resetDelayMs)
    } catch (error) {
      if (!mounted.current) return
      setState('failed')
      onError?.(error)
      timer.current = setTimeout(() => {
        if (mounted.current) setState('idle')
      }, resetDelayMs)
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
  if (iconOnly) {
    return (
      <IconButton
        ref={buttonRef}
        type="button"
        title={title ?? text}
        variant={variant}
        size={size}
        disabled={disabled || state === 'copying'}
        aria-label={text}
        className={[css.icon, className].filter(Boolean).join(' ') || undefined}
        onClick={() => void copy()}
      >
        {stateIcon}
      </IconButton>
    )
  }
  return (
    <Button
      ref={buttonRef}
      type="button"
      title={title}
      variant={variant}
      size={size}
      disabled={disabled || state === 'copying'}
      className={className}
      onClick={() => void copy()}
    >
      {text}
    </Button>
  )
}
