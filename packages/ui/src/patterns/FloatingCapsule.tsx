import type { ComponentPropsWithoutRef } from 'react'
import css from './FloatingCapsule.module.css'

/** Surface for adjacent controls. The host owns placement and control semantics. */
export function FloatingCapsule({ className, ...props }: ComponentPropsWithoutRef<'div'>) {
  return <div {...props} className={[css.capsule, className].filter(Boolean).join(' ')} />
}
