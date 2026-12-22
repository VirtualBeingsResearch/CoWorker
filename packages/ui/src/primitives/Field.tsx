import { useId, type ReactNode } from 'react'
import css from './Field.module.css'

export interface FieldControlProps {
  id: string
  'aria-describedby'?: string
}

export interface FieldProps {
  label: ReactNode
  hint?: ReactNode
  children: ReactNode | ((props: FieldControlProps) => ReactNode)
  className?: string
}

/** A labelled form field. The render-prop form wires id and hint to the control. */
export function Field({ label, hint, children, className }: FieldProps) {
  const id = useId()
  const note = useId()
  return (
    <div className={[css.field, className].filter(Boolean).join(' ')} data-cw-field-group>
      <label htmlFor={id}>{label}</label>
      {typeof children === 'function'
        ? children({ id, ...(hint ? { 'aria-describedby': note } : {}) })
        : children}
      {hint ? (
        <p id={note} className={css.hint}>
          {hint}
        </p>
      ) : null}
    </div>
  )
}
