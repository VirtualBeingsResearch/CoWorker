import { forwardRef, type ComponentPropsWithoutRef } from 'react'
import { createPortal } from 'react-dom'
import css from './MenuSurface.module.css'

type MenuSurfaceProps = ComponentPropsWithoutRef<'div'> & { container?: HTMLElement }

export const MenuSurface = forwardRef<HTMLDivElement, MenuSurfaceProps>(function MenuSurface(
  { container, className, ...props },
  ref,
) {
  const surface = (
    <div
      {...props}
      ref={ref}
      className={[css.surface, className].filter(Boolean).join(' ')}
      data-cw-menu-surface={container ? 'floating' : 'inline'}
    />
  )
  return container ? createPortal(surface, container) : surface
})
