import {
  useId,
  useRef,
  useState,
  type ComponentPropsWithoutRef,
  type KeyboardEventHandler,
  type ReactNode,
  type RefObject,
} from 'react'
import { Button, Modal, SearchField, type SearchFieldProps } from '../primitives/index.js'
import css from './CommandPalette.module.css'

export type PaletteCommand = {
  id: string
  label: string
  hint?: string
  keywords?: readonly string[]
  icon?: ReactNode
  run: () => void
}

type DialogProps = Omit<ComponentPropsWithoutRef<'dialog'>, 'open' | 'onCancel' | 'onClose'> & {
  [key: `data-${string}`]: string | boolean | undefined
}

type PaletteSearchProps = Omit<SearchFieldProps, 'value' | 'onChange'> & {
  [key: `data-${string}`]: string | boolean | undefined
}

/**
 * Mount to open. The caller owns the command source and navigation.
 *
 * A host with its own search backend can control `query`, pass its own
 * `children` results, and receive keys through `onSearchKeyDown`; the dialog,
 * focus containment, IME guards and search field stay shared.
 */
export function CommandPalette({
  title,
  searchLabel,
  emptyLabel,
  closeLabel,
  commands,
  onDismiss,
  className,
  showHeader = true,
  dialogProps,
  query,
  onQueryChange,
  searchInputProps,
  searchRef,
  searchIcon,
  searchExtra,
  searchRowClassName,
  onSearchKeyDown,
  children,
}: {
  title: string
  searchLabel: string
  emptyLabel: string
  closeLabel: string
  commands: readonly PaletteCommand[]
  onDismiss: () => void
  className?: string
  showHeader?: boolean
  dialogProps?: DialogProps
  query?: string
  onQueryChange?: (value: string) => void
  searchInputProps?: PaletteSearchProps
  searchRef?: RefObject<HTMLInputElement | null>
  searchIcon?: ReactNode
  searchExtra?: ReactNode
  searchRowClassName?: string
  onSearchKeyDown?: KeyboardEventHandler<HTMLInputElement>
  children?: ReactNode
}) {
  const [ownQuery, setOwnQuery] = useState('')
  const titleId = useId()
  const internalSearch = useRef<HTMLInputElement>(null)
  const search = searchRef ?? internalSearch
  const results = useRef<HTMLUListElement>(null)
  const typed = query ?? ownQuery
  const normalized = typed.trim().toLocaleLowerCase()
  const matches = commands.filter((command) =>
    `${command.label} ${command.hint ?? ''} ${(command.keywords ?? []).join(' ')}`
      .toLocaleLowerCase()
      .includes(normalized),
  )
  const setQuery = (next: string) => {
    if (query === undefined) setOwnQuery(next)
    onQueryChange?.(next)
  }

  return (
    <Modal
      {...dialogProps}
      aria-labelledby={titleId}
      aria-modal="true"
      role="dialog"
      className={[css.palette, className].filter(Boolean).join(' ')}
      initialFocus={search}
      onDismiss={onDismiss}
      dismissOnBackdrop
    >
      {showHeader ? (
        <header className={css.heading}>
          <h2 id={titleId}>{title}</h2>
          <Button variant="ghost" size="sm" onClick={onDismiss}>
            {closeLabel}
          </Button>
        </header>
      ) : (
        <h2 id={titleId} className={css.srOnly}>
          {title}
        </h2>
      )}
      <div className={[css.searchRow, searchRowClassName].filter(Boolean).join(' ')}>
        {searchIcon && (
          <span className={css.searchIcon} aria-hidden="true">
            {searchIcon}
          </span>
        )}
        <SearchField
          {...searchInputProps}
          ref={search}
          value={typed}
          onChange={setQuery}
          aria-label={searchLabel}
          placeholder={searchLabel}
          className={[css.search, searchInputProps?.className].filter(Boolean).join(' ')}
          onKeyDown={(event) => {
            onSearchKeyDown?.(event)
            if (event.defaultPrevented) return
            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
              event.preventDefault()
              const options = results.current?.querySelectorAll('button')
              options?.[event.key === 'ArrowDown' ? 0 : options.length - 1]?.focus()
            } else if (event.key === 'Enter' && matches[0]) {
              event.preventDefault()
              matches[0].run()
            }
          }}
        />
        {searchExtra}
      </div>
      {children ??
        (matches.length === 0 ? (
          <p role="status" className={css.empty}>
            {emptyLabel}
          </p>
        ) : (
          <ul
            ref={results}
            className={css.results}
            onKeyDown={(event) => {
              if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
              const options = Array.from(event.currentTarget.querySelectorAll('button'))
              const index = options.findIndex((option) => option === event.target)
              if (index < 0) return
              event.preventDefault()
              const next = index + (event.key === 'ArrowDown' ? 1 : -1)
              if (next < 0 || next >= options.length) search.current?.focus()
              else options[next]?.focus()
            }}
          >
            {matches.map((command) => (
              <li key={command.id}>
                <Button className={css.command} variant="ghost" onClick={command.run}>
                  {command.icon}
                  <span>{command.label}</span>
                  {command.hint && <small>{command.hint}</small>}
                </Button>
              </li>
            ))}
          </ul>
        ))}
    </Modal>
  )
}
