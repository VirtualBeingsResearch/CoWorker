import { forwardRef, type ComponentPropsWithoutRef, type ReactNode } from 'react'
import css from './Switch.module.css'

export type SwitchProps = Omit<ComponentPropsWithoutRef<'input'>, 'type' | 'role' | 'children'> & {
  children: ReactNode
}

export const Switch = forwardRef<HTMLInputElement, SwitchProps>(function Switch(
  { children, className, ...input },
  ref,
) {
  return (
    <label className={[css.control, className].filter(Boolean).join(' ')} data-cw-switch>
      <input {...input} ref={ref} className={css.input} type="checkbox" role="switch" />
      <span className={css.track} aria-hidden="true" />
      <span>{children}</span>
    </label>
  )
})
