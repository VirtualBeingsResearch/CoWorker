import { useId, useRef, useState, type ReactNode } from 'react'
import { Button, Modal, SearchField } from '../primitives/index.js'
import css from './CommandPalette.module.css'

export type PaletteCommand = {
  id: string
  label: string
  hint?: string
  icon?: ReactNode
  run: () => void
}

/** Mount to open. The caller owns the command source and navigation. */
export function CommandPalette({ title, searchLabel, emptyLabel, closeLabel, commands, onDismiss }: {
  title: string
  searchLabel: string
  emptyLabel: string
  closeLabel: string
  commands: readonly PaletteCommand[]
  onDismiss: () => void
}) {
  const [query, setQuery] = useState('')
  const titleId = useId()
  const search = useRef<HTMLInputElement>(null)
  const results = useRef<HTMLUListElement>(null)
  const normalized = query.trim().toLocaleLowerCase()
  const matches = commands.filter(command => `${command.label} ${command.hint ?? ''}`.toLocaleLowerCase().includes(normalized))

  return <Modal aria-labelledby={titleId} className={css.palette} initialFocus={search} onDismiss={onDismiss} dismissOnBackdrop>
    <header className={css.heading}><h2 id={titleId}>{title}</h2><Button variant="ghost" size="sm" onClick={onDismiss}>{closeLabel}</Button></header>
    <SearchField ref={search} value={query} onChange={setQuery} aria-label={searchLabel} placeholder={searchLabel} className={css.search} onKeyDown={event => {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault()
        const options = results.current?.querySelectorAll('button')
        options?.[event.key === 'ArrowDown' ? 0 : options.length - 1]?.focus()
      } else if (event.key === 'Enter' && matches[0]) {
        event.preventDefault()
        matches[0].run()
      }
    }} />
    {matches.length === 0 ? <p role="status" className={css.empty}>{emptyLabel}</p> :
      <ul ref={results} className={css.results} onKeyDown={event => {
        if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
        const options = Array.from(event.currentTarget.querySelectorAll('button'))
        const index = options.findIndex(option => option === event.target)
        if (index < 0) return
        event.preventDefault()
        const next = index + (event.key === 'ArrowDown' ? 1 : -1)
        if (next < 0 || next >= options.length) search.current?.focus()
        else options[next]?.focus()
      }}>
        {matches.map(command => <li key={command.id}><Button className={css.command} variant="ghost" onClick={command.run}>
          {command.icon}<span>{command.label}</span>{command.hint && <small>{command.hint}</small>}
        </Button></li>)}
      </ul>}
  </Modal>
}
