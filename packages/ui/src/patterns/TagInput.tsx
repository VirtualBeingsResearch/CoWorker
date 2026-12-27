import { useId, useRef, useState, type ReactNode } from 'react'
import { useCompositionGuard } from '../hooks/keyboard-composition.js'
import { Chip } from '../primitives/Chip.js'
import css from './TagInput.module.css'

export type TagInputProps = {
  values: readonly string[]
  onChange: (next: string[]) => void
  placeholder?: string
  /** Names the add affordance and the entry field. */
  addLabel: string
  /** Builds each chip's remove affordance label. */
  removeLabel: (value: string) => string
  emptyLabel?: ReactNode
  /** Returns an error message to reject a candidate, undefined to accept. */
  validate?: (candidate: string) => string | undefined
  allowDuplicates?: boolean
  disabled?: boolean
  className?: string
}

/** A chip list with an inline add entry. Enter commits through the IME guard;
    duplicates are dropped unless `allowDuplicates` is set. Avoids an inner
    <form> so it can sit inside host forms without illegal nested forms. */
export function TagInput({
  values,
  onChange,
  placeholder,
  addLabel,
  removeLabel,
  emptyLabel,
  validate,
  allowDuplicates = false,
  disabled,
  className,
}: TagInputProps) {
  const fieldId = useId()
  const errorId = useId()
  const inputRef = useRef<HTMLInputElement>(null)
  const { guards: guardComposition } = useCompositionGuard(inputRef)
  const [draft, setDraft] = useState('')
  const [error, setError] = useState('')

  const commit = () => {
    if (disabled) return
    const candidate = draft.trim()
    if (!candidate) return
    const duplicate = !allowDuplicates && values.includes(candidate)
    const invalid = duplicate ? undefined : validate?.(candidate)
    if (invalid) {
      setError(invalid)
      return
    }
    setError('')
    if (!duplicate) onChange([...values, candidate])
    setDraft('')
  }

  return (
    <div className={[css.root, className].filter(Boolean).join(' ')} data-cw-tag-input>
      {values.length ? (
        <ul className={css.list}>
          {values.map((value, index) => (
            <li key={allowDuplicates ? `${value}-${index}` : value}>
              <Chip
                tone="neutral"
                onRemove={
                  disabled
                    ? undefined
                    : () => onChange(values.filter((_, itemIndex) => itemIndex !== index))
                }
                removeLabel={removeLabel(value)}
              >
                {value}
              </Chip>
            </li>
          ))}
        </ul>
      ) : (
        emptyLabel && (
          <p className={css.empty} role="status">
            {emptyLabel}
          </p>
        )
      )}
      <div className={css.add}>
        <input
          ref={inputRef}
          id={fieldId}
          name="candidate"
          className={css.entry}
          type="text"
          value={draft}
          disabled={disabled}
          placeholder={placeholder}
          aria-label={addLabel}
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? errorId : undefined}
          autoComplete="off"
          onChange={(event) => {
            setDraft(event.currentTarget.value)
            if (error) setError('')
          }}
          onKeyDown={(event) => {
            if (event.key !== 'Enter') return
            // An IME commit Enter must not add a tag or submit an enclosing form.
            if (guardComposition(event.nativeEvent)) return
            event.preventDefault()
            commit()
          }}
        />
        <button type="button" className={css.submit} disabled={disabled} onClick={commit}>
          {addLabel}
        </button>
        {error && (
          <p id={errorId} className={css.error} role="alert">
            {error}
          </p>
        )}
      </div>
    </div>
  )
}
