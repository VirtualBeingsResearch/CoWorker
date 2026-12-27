import { forwardRef, type ButtonHTMLAttributes } from 'react'
import css from './Button.module.css'

export type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  /** `plain` keeps the button semantics without painting over a caller's own layout. */
  variant?: 'outline' | 'primary' | 'ghost' | 'danger' | 'plain'
  size?: 'sm' | 'md'
}

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { type = 'button', variant = 'outline', size = 'md', className, ...props },
  ref,
) {
  return (
    <button
      {...props}
      ref={ref}
      type={type}
      data-cw-button
      data-cw-variant={variant}
      data-cw-size={size}
      className={[variant === 'plain' ? '' : css.button, className].filter(Boolean).join(' ')}
    />
  )
})
