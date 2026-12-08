import { forwardRef } from 'react'
import { Button, type ButtonProps } from './Button.js'
import css from './IconButton.module.css'

type IconButtonProps = ButtonProps & { 'aria-label': string }

export const IconButton = forwardRef<HTMLButtonElement, IconButtonProps>(function IconButton(
  { size = 'sm', className, children, ...props },
  ref,
) {
  return (
    <Button
      {...props}
      ref={ref}
      size={size}
      className={[css.icon, className].filter(Boolean).join(' ')}
    >
      <span aria-hidden="true">{children}</span>
    </Button>
  )
})
