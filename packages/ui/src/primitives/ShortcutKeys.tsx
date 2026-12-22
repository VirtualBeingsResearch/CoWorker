import type { ReactNode } from 'react'
import css from './ShortcutKeys.module.css'

/** Caller supplies the shortcut label displayed alongside the action. */
export function ShortcutKeys({ children, className }: { children: ReactNode; className?: string }) {
  return <kbd className={[css.keys, className].filter(Boolean).join(' ')}>{children}</kbd>
}
