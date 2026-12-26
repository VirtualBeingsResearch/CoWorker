import { useId, useRef, useState, type FormEvent, type ReactNode } from 'react'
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
    duplicates are dropped unless `allowDuplicates` is set. */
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
  const formRef = useRef<HTMLFormElement>(null)
  const { guards: guardComposition } = useCompositionGuard(formRef)
  const [error, setError] = useState('')

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (disabled) return
    // An IME commit Enter must not add a tag.
    const native = event.nativeEvent
    if (native instanceof KeyboardEvent && guardComposition(native)) return
    const data = new FormData(event.currentTarget)
    const candidate = String(data.get('candidate') ?? '').trim()
    if (!candidate) return
    const duplicate = !allowDuplicates && values.includes(candidate)
    const invalid = duplicate ? undefined : validate?.(candidate)
    if (invalid) {
      setError(invalid)
      return
    }
    setError('')
    if (!duplicate) onChange([...values, candidate])
    formRef.current?.reset()
  }

  return (
    <div className={[css.root, className].filter(Boolean).join(' ')} data-cw-tag-input>
      {values.length ? (
        <ul className={css.list}>
          {values.map((value) => (
            <li key={value}>
              <Chip
                tone="neutral"
                onRemove={disabled ? undefined : () => onChange(values.filter((v) => v !== value))}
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
      <form ref={formRef} className={css.add} onSubmit={submit}>
        <input
          id={fieldId}
          name="candidate"
          className={css.entry}
          type="text"
          disabled={disabled}
          placeholder={placeholder}
          aria-label={addLabel}
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? errorId : undefined}
          autoComplete="off"
        />
        <button type="submit" className={css.submit} disabled={disabled}>
          {addLabel}
        </button>
        {error && (
          <p id={errorId} className={css.error} role="alert">
            {error}
          </p>
        )}
      </form>
    </div>
  )
}
