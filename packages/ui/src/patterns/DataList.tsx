import type { Key, ReactNode } from 'react'
import css from './DataList.module.css'

export function DataList<T>({
  items,
  itemKey,
  renderItem,
  className,
  'aria-label': label,
}: {
  items: readonly T[]
  itemKey: (item: T) => Key
  renderItem: (item: T) => ReactNode
  className?: string
  'aria-label': string
}) {
  return (
    // Keep the list exposed to Safari accessibility even when its markers are hidden.
    <ul
      role="list"
      aria-label={label}
      className={[css.list, className].filter(Boolean).join(' ')}
      data-cw-data-list
    >
      {items.map((item) => (
        <li className={css.item} key={itemKey(item)}>
          {renderItem(item)}
        </li>
      ))}
    </ul>
  )
}
