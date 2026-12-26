import { forwardRef, useCallback, useRef, useState, type ComponentPropsWithoutRef } from 'react'
import { IconButton } from './IconButton.js'
import { Input } from './FormControl.js'
import { Eye, EyeOff } from '../icons/index.js'
import css from './SecretInput.module.css'

export type SecretInputProps = Omit<ComponentPropsWithoutRef<'input'>, 'type'> & {
  /** aria-label while the value is masked; activating reveals plain text. */
  showLabel: string
  /** aria-label while the value is plain text; activating masks it again. */
  hideLabel: string
  /** Provided values render a one-click clear action while the field holds text. */
  clearLabel?: string
  /** Runs after clearing. Uncontrolled fields are emptied before this runs. */
  onClear?: () => void
}

/** A secret entry field with an embedded reveal toggle. Controlled and
    uncontrolled usage both work: pass `value`/`onChange` or `defaultValue`. */
export const SecretInput = forwardRef<HTMLInputElement, SecretInputProps>(function SecretInput(
  {
    showLabel,
    hideLabel,
    clearLabel,
    onClear,
    value,
    defaultValue,
    disabled,
    readOnly,
    onChange,
    className,
    ...props
  },
  ref,
) {
  const input = useRef<HTMLInputElement | null>(null)
  const attachInput = useCallback(
    (node: HTMLInputElement | null) => {
      input.current = node
      if (typeof ref === 'function') ref(node)
      else if (ref) ref.current = node
    },
    [ref],
  )
  const [revealed, setRevealed] = useState(false)
  const [hasValue, setHasValue] = useState(
    () =>
      (typeof value === 'string' && value.length > 0) ||
      (typeof defaultValue === 'string' && defaultValue.length > 0),
  )
  const clearable = Boolean(clearLabel) && !disabled && !readOnly

  return (
    <span className={[css.secret, className].filter(Boolean).join(' ')} data-cw-secret>
      <Input
        {...props}
        ref={attachInput}
        value={value}
        defaultValue={defaultValue}
        type={revealed ? 'text' : 'password'}
        disabled={disabled}
        readOnly={readOnly}
        className={css.input}
        onChange={(event) => {
          setHasValue(event.currentTarget.value.length > 0)
          onChange?.(event)
        }}
      />
      <span className={css.actions}>
        {clearLabel !== undefined && clearable && hasValue && (
          <IconButton
            size="sm"
            variant="ghost"
            aria-label={clearLabel}
            title={clearLabel}
            onClick={() => {
              const element = input.current
              if (element && value === undefined) {
                element.value = ''
                setHasValue(false)
                element.focus({ preventScroll: true })
              }
              onClear?.()
            }}
          >
            <CloseIcon />
          </IconButton>
        )}
        <IconButton
          size="sm"
          variant="ghost"
          aria-label={revealed ? hideLabel : showLabel}
          aria-pressed={revealed}
          onClick={() => setRevealed((current) => !current)}
        >
          {revealed ? <EyeOff /> : <Eye />}
        </IconButton>
      </span>
    </span>
  )
})

function CloseIcon() {
  return (
    <svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16" fill="none">
      <path d="m4 4 8 8M12 4l-8 8" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  )
}
