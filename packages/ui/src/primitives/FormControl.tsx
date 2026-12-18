import { forwardRef, type ComponentPropsWithoutRef } from 'react'
import css from './FormControl.module.css'

function classes(base: string | undefined, custom: string | undefined) {
  return [base, custom].filter(Boolean).join(' ')
}

export const Input = forwardRef<HTMLInputElement, ComponentPropsWithoutRef<'input'>>(function Input(
  { className, type = 'text', ...props },
  ref,
) {
  return (
    <input
      {...props}
      ref={ref}
      type={type}
      data-cw-field
      className={classes(css.field, className)}
    />
  )
})

export const Textarea = forwardRef<HTMLTextAreaElement, ComponentPropsWithoutRef<'textarea'>>(
  function Textarea({ className, ...props }, ref) {
    return <textarea {...props} ref={ref} data-cw-field className={classes(css.field, className)} />
  },
)

type CheckProps = Omit<ComponentPropsWithoutRef<'input'>, 'type' | 'role'>

export const Checkbox = forwardRef<HTMLInputElement, CheckProps>(function Checkbox(
  { className, ...props },
  ref,
) {
  return <input {...props} ref={ref} type="checkbox" className={classes(css.check, className)} />
})

export const Radio = forwardRef<HTMLInputElement, CheckProps>(function Radio(
  { className, ...props },
  ref,
) {
  return <input {...props} ref={ref} type="radio" className={classes(css.check, className)} />
})
