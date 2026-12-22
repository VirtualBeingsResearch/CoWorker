import { forwardRef, type ComponentPropsWithoutRef } from 'react'
import css from './Pill.module.css'

export type PillProps = Omit<ComponentPropsWithoutRef<'button'>, 'type' | 'aria-pressed'> & {
  pressed: boolean
  appearance?: 'default' | 'inherit'
}

/** A filter or toggle with a persistent pressed state. */
export const Pill = forwardRef<HTMLButtonElement, PillProps>(function Pill(
  { pressed, appearance = 'default', className, ...props },
  ref,
) {
  return (
    <button
      {...props}
      ref={ref}
      type="button"
      aria-pressed={pressed}
      className={
        appearance === 'inherit' ? className : [css.pill, className].filter(Boolean).join(' ')
      }
    />
  )
})
