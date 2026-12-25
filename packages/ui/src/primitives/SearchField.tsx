import {
  forwardRef,
  useCallback,
  useRef,
  useState,
  type ComponentPropsWithoutRef,
  type ReactNode,
} from 'react'
import { useCompositionGuard } from '../hooks/keyboard-composition.js'
import { Input } from './FormControl.js'
import css from './SearchField.module.css'

type SearchDecoration = {
  className?: string
  icon?: ReactNode
  clear?: { label: string; title?: string; className?: string; icon: ReactNode }
}

export type SearchFieldProps = Omit<
  ComponentPropsWithoutRef<'input'>,
  'type' | 'value' | 'defaultValue' | 'onChange'
> & {
  value: string
  onChange: (value: string) => void
  decoration?: SearchDecoration
}

/** Keeps unfinished IME input visible while publishing only committed search text.
    With `decoration`, the field renders inside a framed search box owned by this
    component (icon slot, focus ring on the frame, optional clear action); the
    input itself stays the shared Input primitive, so callers only add sizing. */
export const SearchField = forwardRef<HTMLInputElement, SearchFieldProps>(function SearchField(
  {
    value,
    onChange,
    decoration,
    disabled,
    readOnly,
    onCompositionStart,
    onCompositionEnd,
    onKeyDown,
    ...inputProps
  },
  ref,
) {
  const input = useRef<HTMLInputElement | null>(null)
  const attachInput = useCallback(
    (node: HTMLInputElement | null) => {
      input.current = node
      if (typeof ref === 'function') return ref(node)
      if (ref) ref.current = node
    },
    [ref],
  )
  const { guards } = useCompositionGuard(input)
  const composing = useRef(false)
  const [draft, setDraft] = useState<string | null>(null)
  const current = draft ?? value

  const field = (
    <Input
      {...inputProps}
      ref={attachInput}
      className={
        decoration
          ? [css.input, inputProps.className].filter(Boolean).join(' ')
          : inputProps.className
      }
      type="search"
      disabled={disabled}
      readOnly={readOnly}
      value={current}
      onCompositionStart={(event) => {
        composing.current = true
        setDraft(event.currentTarget.value)
        onCompositionStart?.(event)
      }}
      onCompositionEnd={(event) => {
        composing.current = false
        setDraft(null)
        const next = event.currentTarget.value
        if (next !== value) onChange(next)
        onCompositionEnd?.(event)
      }}
      onChange={(event) => {
        const next = event.currentTarget.value
        if (composing.current) setDraft(next)
        else if (next !== value) onChange(next)
      }}
      onKeyDown={(event) => {
        if (guards(event.nativeEvent)) return
        onKeyDown?.(event)
      }}
    />
  )

  if (!decoration) return field
  const { clear } = decoration
  return (
    <div className={[css.search, decoration.className].filter(Boolean).join(' ')}>
      {decoration.icon && <span className={css.searchIcon}>{decoration.icon}</span>}
      {field}
      {/* Hidden while a composition is live: clearing mid-composition would leave
          the pending commit text to diff against the cleared value. */}
      {clear && current && !disabled && !readOnly && !composing.current && (
        <button
          type="button"
          className={[css.searchClear, clear.className].filter(Boolean).join(' ')}
          aria-label={clear.label}
          title={clear.title}
          onClick={() => {
            composing.current = false
            setDraft(null)
            onChange('')
            input.current?.focus({ preventScroll: true })
          }}
        >
          {clear.icon}
        </button>
      )}
    </div>
  )
})
