/*
 * The title of a document, written in place. While the account may rename
 * the document it is a field: a pause in typing, leaving the field, or
 * Enter keeps it, and Enter takes the keyboard into the first line of the
 * text. What another account changed meanwhile does not overwrite words this
 * account is in the middle of writing; a title that was not kept goes back
 * to the last one that was.
 */
import { useEffect, useRef, useState } from 'react'
import type { ChangeEvent, KeyboardEvent as ReactKeyboardEvent } from 'react'
import { useTr } from '../i18n.js'

const TITLE_MAX = 200
const PAUSE_MS = 400

export function DocTitle({
  title,
  canRename,
  save,
  enterBody,
}: {
  title: string
  canRename: boolean
  save(next: string): Promise<void>
  enterBody(): void
}) {
  const tr = useTr()
  const [value, setValue] = useState(title)
  const [error, setError] = useState<string | null>(null)
  const committed = useRef(title)
  const latest = useRef(title)
  const draft = useRef(title)
  const focused = useRef(false)
  const composing = useRef(false)
  const saving = useRef(false)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)

  const clearTimer = (): void => {
    if (timer.current) clearTimeout(timer.current)
    timer.current = null
  }

  const adopt = (next: string): void => {
    committed.current = next
    draft.current = next
    setValue(next)
  }

  // A title from the host is taken unless this field is being written in or
  // waiting for its own save.
  useEffect(() => {
    latest.current = title
    if (focused.current || saving.current) return
    committed.current = title
    draft.current = title
    setValue(title)
  }, [title])

  useEffect(() => clearTimer, [])

  const persist = (why: 'enter' | 'blur' | 'pause', raw = draft.current): void => {
    clearTimer()
    const next = raw.trim()
    if (!next) {
      if (why === 'enter') {
        setError(tr('platform.ui.doc.titleRequired'))
        return
      }
      adopt(committed.current)
      setError(null)
      return
    }
    if (next === committed.current) {
      if (why === 'blur' && !focused.current) {
        // Nothing was written here; take whatever another account wrote meanwhile.
        adopt(latest.current)
      }
      setError(null)
      return
    }
    if (saving.current) {
      // One change is with the host; this one is kept for the answer, and no sooner.
      timer.current = setTimeout(() => {
        timer.current = null
        persist('pause')
      }, 80)
      return
    }
    saving.current = true
    setError(null)
    save(next)
      .then(() => {
        committed.current = next
        latest.current = next
        if (!focused.current) adopt(next)
      })
      .catch((failure: unknown) => {
        adopt(committed.current)
        setError(
          failure instanceof Error && failure.message
            ? failure.message
            : tr('platform.ui.common.notDone'),
        )
      })
      .finally(() => {
        saving.current = false
      })
  }

  const schedule = (): void => {
    clearTimer()
    if (composing.current) return
    timer.current = setTimeout(() => {
      timer.current = null
      persist('pause')
    }, PAUSE_MS)
  }

  const change = (event: ChangeEvent<HTMLInputElement>): void => {
    const next = event.target.value.slice(0, TITLE_MAX)
    setValue(next)
    draft.current = next
    setError(null)
    schedule()
  }

  const focus = (): void => {
    focused.current = true
    setError(null)
  }

  const blur = (): void => {
    focused.current = false
    clearTimer()
    const next = draft.current.trim()
    if (!next) {
      adopt(committed.current)
      setError(null)
      return
    }
    if (next === committed.current) {
      adopt(latest.current)
      setError(null)
      return
    }
    persist('blur')
  }

  const press = (event: ReactKeyboardEvent<HTMLInputElement>): void => {
    if (event.key !== 'Enter' || event.nativeEvent.isComposing) return
    event.preventDefault()
    if (!draft.current.trim()) {
      setError(tr('platform.ui.doc.titleRequired'))
      return
    }
    persist('enter')
    enterBody()
  }

  if (!canRename) return <h1 className="pw-title">{title || tr('platform.ui.common.untitled')}</h1>

  return (
    <div className="pw-title-edit">
      <input
        className="pw-title pw-title-input"
        value={value}
        maxLength={TITLE_MAX}
        placeholder={
          committed.current
            ? tr('platform.ui.doc.untitledPlaceholder')
            : tr('platform.ui.common.untitled')
        }
        aria-label={tr('platform.ui.doc.titleLabel')}
        aria-invalid={error ? true : undefined}
        data-pw-doc-title
        onFocus={focus}
        onBlur={blur}
        onChange={change}
        onKeyDown={press}
        onCompositionStart={() => {
          composing.current = true
        }}
        onCompositionEnd={() => {
          composing.current = false
          schedule()
        }}
      />
      {error && (
        <p className="pw-title-error" data-cw-title-error role="alert">
          {error}
        </p>
      )}
    </div>
  )
}
