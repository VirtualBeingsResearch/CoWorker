import { useId, type ReactNode } from 'react'
import css from './Field.module.css'

export interface FieldControlProps {
  id: string
  'aria-describedby'?: string
  'aria-invalid'?: true
  required?: boolean
}

export interface FieldProps {
  label: ReactNode
  hint?: ReactNode
  /** Rendered inline as a `role="alert"` message and merged into aria-describedby. */
  error?: ReactNode
  /** Draws a visual marker beside the label and passes `required` to the control. */
  required?: boolean
  children: ReactNode | ((props: FieldControlProps) => ReactNode)
  className?: string
}

/** A labelled form field. The render-prop form wires id, hint and error to the control. */
export function Field({ label, hint, error, required, children, className }: FieldProps) {
  const id = useId()
  const note = useId()
  const alert = useId()
  const describedBy = [hint ? note : '', error ? alert : ''].filter(Boolean).join(' ') || undefined
  return (
    <div className={[css.field, className].filter(Boolean).join(' ')} data-cw-field-group>
      <label htmlFor={id}>
        {label}
        {required && (
          <span className={css.required} aria-hidden="true">
            {' '}
            *
          </span>
        )}
      </label>
      {typeof children === 'function'
        ? children({
            id,
            ...(describedBy ? { 'aria-describedby': describedBy } : {}),
            ...(error ? { 'aria-invalid': true } : {}),
            ...(required ? { required: true } : {}),
          })
        : children}
      {error ? (
        <p id={alert} className={css.error} role="alert">
          {error}
        </p>
      ) : null}
      {hint ? (
        <p id={note} className={css.hint}>
          {hint}
        </p>
      ) : null}
    </div>
  )
}
