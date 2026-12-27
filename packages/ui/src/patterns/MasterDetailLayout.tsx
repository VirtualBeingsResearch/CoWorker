import type { HTMLAttributes } from 'react'
import css from './MasterDetailLayout.module.css'

type LayoutProps = HTMLAttributes<HTMLElement> & { as?: 'div' | 'section' }
type PaneProps = HTMLAttributes<HTMLElement> & { as?: 'aside' | 'div' | 'section' }

/** Two-pane grid. Consumers choose when to stack or hide a pane with their own media or container rules. */
export function MasterDetailLayout({ as: Layout = 'div', className, ...props }: LayoutProps) {
  return <Layout {...props} className={className ? `${css.layout} ${className}` : css.layout} />
}

/** A direct grid child that can shrink below its contents' intrinsic inline size. */
export function MasterDetailPane({ as: Pane = 'div', className, ...props }: PaneProps) {
  return <Pane {...props} className={className ? `${css.pane} ${className}` : css.pane} />
}
