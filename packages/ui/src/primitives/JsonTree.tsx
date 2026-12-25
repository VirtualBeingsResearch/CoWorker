import { useState } from 'react'
import { useScrollableRegion } from '../hooks/scrollableRegion.js'
import { CodeSurface } from './CodeSurface.js'
import { DisclosureRow } from './DisclosureRow.js'
import css from './CodeSurface.module.css'

type Branch = Record<string, unknown> | readonly unknown[]

function isBranch(value: unknown): value is Branch {
  return value !== null && typeof value === 'object'
}

function JsonEntries({ value }: { value: Branch }) {
  const entries = Object.entries(value)
  return (
    <ul className={css.entries}>
      {entries.map(([key, child]) => (
        <li key={key}>
          <JsonEntry name={Array.isArray(value) ? undefined : key} value={child} />
        </li>
      ))}
    </ul>
  )
}

function JsonEntry({ name, value }: { name?: string; value: unknown }) {
  const [expanded, setExpanded] = useState(false)
  const prefix = name === undefined ? '' : `${JSON.stringify(name)}: `
  if (!isBranch(value) || !Object.keys(value).length) {
    return (
      <code>
        {prefix}
        {JSON.stringify(value)}
      </code>
    )
  }
  return (
    <DisclosureRow
      summary={
        <code>
          {prefix}
          {Array.isArray(value) ? '[…]' : '{…}'}
        </code>
      }
      onToggle={(event) => {
        if (event.currentTarget.open) setExpanded(true)
      }}
    >
      {expanded && <JsonEntries value={value} />}
    </DisclosureRow>
  )
}

/** A read-only viewer for parsed JSON. Nested branches materialize on first expansion. */
export function JsonTree({ value, label }: { value: unknown; label: string }) {
  if (!isBranch(value) || !Object.keys(value).length) {
    return <CodeSurface label={label} text={JSON.stringify(value) ?? ''} />
  }
  return <JsonBranchSurface value={value} label={label} />
}

function JsonBranchSurface({ value, label }: { value: Branch; label: string }) {
  const { viewport, content } = useScrollableRegion<HTMLDivElement, HTMLDivElement>(
    { label },
    'both',
  )
  const array = Array.isArray(value)
  return (
    <div ref={viewport} className={css.surface} data-cw-scroll="overlay">
      <div ref={content}>
        <code>{array ? '[' : '{'}</code>
        <JsonEntries value={value} />
        <code>{array ? ']' : '}'}</code>
      </div>
    </div>
  )
}
