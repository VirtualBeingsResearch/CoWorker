import type { Key, ReactNode } from 'react'
import css from './KeyValueList.module.css'

type KeyValueEntry = {
  id: Key
  term: ReactNode
  value: ReactNode
  className?: string
  valueClassName?: string
  valueTitle?: string
}

export function KeyValueList({
  entries,
  layout = 'inline',
  className,
}: {
  entries: readonly KeyValueEntry[]
  layout?: 'inline' | 'cards'
  className?: string
}) {
  return (
    <dl
      className={[css.list, className].filter(Boolean).join(' ')}
      data-cw-key-value-layout={layout}
    >
      {entries.map(({ id, term, value, className: rowClass, valueClassName, valueTitle }) => (
        <div key={id} className={[css.entry, rowClass].filter(Boolean).join(' ')}>
          <dt className={css.term}>{term}</dt>
          <dd className={[css.value, valueClassName].filter(Boolean).join(' ')} title={valueTitle}>
            {value}
          </dd>
        </div>
      ))}
    </dl>
  )
}
