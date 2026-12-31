import { forwardRef, useCallback, useRef, useState, type ComponentPropsWithoutRef } from 'react'
import { IconButton } from './IconButton.js'
import { Input } from './FormControl.js'
import { Close, Eye, EyeOff } from '../icons/index.js'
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
  const controlled = value !== undefined
  const [uncontrolledHasValue, setUncontrolledHasValue] = useState(
    () => typeof defaultValue === 'string' && defaultValue.length > 0,
  )
  const hasValue = controlled ? String(value).length > 0 : uncontrolledHasValue
  const clearable = Boolean(clearLabel) && !disabled && !readOnly
  const invalid = props['aria-invalid'] === true || props['aria-invalid'] === 'true'

  return (
    <span
      className={[css.secret, className].filter(Boolean).join(' ')}
      data-cw-secret
      data-cw-invalid={invalid || undefined}
    >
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
          if (!controlled) setUncontrolledHasValue(event.currentTarget.value.length > 0)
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
              if (element && !controlled) {
                element.value = ''
                setUncontrolledHasValue(false)
              }
              onClear?.()
              element?.focus({ preventScroll: true })
            }}
          >
            <Close size={14} />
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
