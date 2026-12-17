/*
 * The way to anything in the account's Spaces without knowing where it is: a
 * question typed once, answered from every module of every Space.
 *
 * It opens with ⌘K or Ctrl+K, and goes away with Escape. While it is open it
 * holds the keys: up and down move through what was found, Enter opens what
 * is marked, Tab stays inside — nothing behind it is reached until it is
 * closed. What was found is said and never drawn: a title is text, whoever
 * wrote it.
 */
import { pwClass } from '../classes.js'
import { useEffect, useId, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { failureOf, type PlatformFailure } from '../failure.js'
import { partsOf, shown, type Found, type Part } from '../search.js'
import { useI18n, type Translate } from '../../i18n.js'
import { useCompositionGuard } from '../../hooks/keyboard-composition.js'
import { CommandPalette } from '../../patterns/CommandPalette.js'
import type { SearchHitView } from '../types.js'
import { MenuSurface, Tag, Skeleton } from '../../primitives/index.js'
import { Failure } from './controls.js'
import { Search as SearchMark } from '../../icons/index.js'
import { useSurface } from '../surface.js'

/** How long after the last letter before the host is asked: a word still being typed is not a question yet. */
const WAIT_MS = 200

type Reading =
  | { status: 'idle' }
  | { status: 'asking' }
  | { status: 'ready'; found: Found[] }
  | { status: 'failed'; failure: PlatformFailure }

/** The word a module goes by, as the palette says it. */
const wordOf = (tr: Translate, module: SearchHitView['module']): string =>
  tr(`platform.ui.search.module.${module}`)

/** When something last changed, shortly; nothing when the host keeps no such time. */
const whenOf = (locale: string, at: string | null): string => {
  const then = at ? Date.parse(at) : Number.NaN
  if (!Number.isFinite(then)) return ''
  return new Date(then).toLocaleString(locale, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  })
}

/** A title with the words looked for marked. */
function Said({ parts }: { parts: Part[] }) {
  return (
    <>
      {parts.map((part, at) =>
        part.match ? (
          <mark key={at} className={pwClass('pw-palette-word')} data-cw-palette-word>
            {part.text}
          </mark>
        ) : (
          <span key={at}>{part.text}</span>
        ),
      )}
    </>
  )
}

export function Palette({
  close,
  open,
}: {
  close: () => void
  /** Opens what was found, by its address, in the Space it is in. */
  open: (uri: string, spaceId: string) => void
}) {
  const { locale, tr } = useI18n()
  const { look, space } = useSurface()
  const [typed, setTyped] = useState('')
  const [reading, setReading] = useState<Reading>({ status: 'idle' })
  const [marked, setMarked] = useState(0)
  const [again, setAgain] = useState(0)
  const asked = typed.trim()
  const list = useId()
  const field = useRef<HTMLInputElement>(null)
  const { guards } = useCompositionGuard(field)
  const found = reading.status === 'ready' ? shown(reading.found, space?.space_id) : []
  const at = Math.min(marked, Math.max(found.length - 1, 0))
  const optionOf = (index: number): string => `${list}-${index}`

  // The question is asked once the last letter has stood still, and only the last question's answer is shown.
  useEffect(() => {
    if (!asked) {
      setReading({ status: 'idle' })
      return
    }
    let live = true
    setReading({ status: 'asking' })
    const timer = setTimeout(() => {
      look(asked).then(
        (answer) => {
          if (live) setReading({ status: 'ready', found: answer })
        },
        (refused: unknown) => {
          if (live) setReading({ status: 'failed', failure: failureOf(refused) })
        },
      )
    }, WAIT_MS)
    return () => {
      live = false
      clearTimeout(timer)
    }
  }, [asked, look, again])

  // The first of what was found is what Enter opens, until the person marks another.
  useEffect(() => {
    setMarked(0)
  }, [reading])

  // What is marked stays in view.
  useEffect(() => {
    if (found.length) document.getElementById(`${list}-${at}`)?.scrollIntoView({ block: 'nearest' })
  }, [at, found.length, list])

  const openFound = (one: Found | undefined): void => {
    if (!one) return
    close()
    open(one.hit.object_uri, one.space.space_id)
  }

  const onKey = (event: ReactKeyboardEvent<HTMLInputElement>): void => {
    // A key that is writing a word in another script is the input's own, not the palette's.
    if (guards(event.nativeEvent)) return
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      if (found.length) {
        const step = event.key === 'ArrowDown' ? 1 : -1
        setMarked((at + step + found.length) % found.length)
      }
    } else if (event.key === 'Enter') {
      event.preventDefault()
      openFound(found[at])
    }
  }

  return (
    <CommandPalette
      title={tr('platform.ui.search.title')}
      searchLabel={tr('platform.ui.search.placeholder')}
      emptyLabel={tr('platform.ui.search.none', { q: asked })}
      closeLabel={tr('platform.ui.common.close')}
      commands={[]}
      onDismiss={close}
      className={pwClass('pw-palette')}
      showHeader={false}
      query={typed}
      onQueryChange={setTyped}
      searchRef={field}
      searchIcon={<SearchMark />}
      searchExtra={
        <kbd className={pwClass('pw-kbd')} data-cw-shortcut aria-hidden="true">
          ESC
        </kbd>
      }
      searchRowClassName={pwClass('pw-palette-ask')}
      searchInputProps={{
        role: 'combobox',
        'aria-expanded': found.length > 0,
        'aria-controls': list,
        'aria-autocomplete': 'list',
        'aria-activedescendant': found.length ? optionOf(at) : undefined,
        autoComplete: 'off',
        spellCheck: false,
        'data-pw-search-text': true,
      }}
      onSearchKeyDown={onKey}
      dialogProps={{ 'data-pw-search': true }}
    >
      <div className={pwClass('pw-palette-body')} data-pw-search-body={reading.status}>
        {reading.status === 'idle' && (
          <p className={pwClass('pw-palette-note pw-muted')}>{tr('platform.ui.search.hint')}</p>
        )}
        {reading.status === 'asking' && <Skeleton rows={3} />}
        {reading.status === 'failed' && (
          <Failure failure={reading.failure} again={() => setAgain((count) => count + 1)} />
        )}
        {reading.status === 'ready' && found.length === 0 && (
          <p className={pwClass('pw-palette-note')} role="status">
            {tr('platform.ui.search.none', { q: asked })}
          </p>
        )}
        {found.length > 0 && (
          <MenuSurface style={{ display: 'contents' }}>
            <ul
              role="listbox"
              id={list}
              aria-label={tr('platform.ui.search.found', { n: found.length })}
            >
              {found.map((one, index) => (
                <li
                  key={one.hit.object_uri}
                  role="option"
                  id={optionOf(index)}
                  aria-selected={index === at}
                  className={pwClass(`pw-palette-hit${index === at ? ' is-marked' : ''}`)}
                  data-pw-search-hit={one.hit.module}
                  onMouseDown={(event) => event.preventDefault()}
                  onMouseEnter={() => setMarked(index)}
                  onClick={() => openFound(one)}
                >
                  <span className={pwClass('pw-palette-hit-text')}>
                    <span className={pwClass('pw-palette-hit-title')}>
                      <Said parts={partsOf(one.hit.title, asked)} />
                    </span>
                    <span className={pwClass('pw-palette-hit-sub pw-muted')}>
                      {[one.space.name, whenOf(locale, one.hit.updated_at)]
                        .filter(Boolean)
                        .join(' · ')}
                    </span>
                  </span>
                  <Tag tone="accent">{wordOf(tr, one.hit.module)}</Tag>
                </li>
              ))}
            </ul>
          </MenuSurface>
        )}
      </div>
    </CommandPalette>
  )
}
