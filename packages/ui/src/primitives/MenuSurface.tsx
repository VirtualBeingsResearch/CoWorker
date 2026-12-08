import { forwardRef, type ComponentPropsWithoutRef } from 'react'
import { createPortal } from 'react-dom'
import css from './MenuSurface.module.css'

type MenuSurfaceProps = ComponentPropsWithoutRef<'div'> & { container: HTMLElement }

export const MenuSurface = forwardRef<HTMLDivElement, MenuSurfaceProps>(function MenuSurface(
  { container, className, ...props },
  ref,
) {
  return createPortal(
    <div {...props} ref={ref} className={[css.surface, className].filter(Boolean).join(' ')} />,
    container,
  )
})
