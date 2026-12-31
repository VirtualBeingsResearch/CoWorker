import { useCallback, useEffect, useRef, type RefObject } from 'react'

type CompositionObserver = {
  guards(event: KeyboardEvent): boolean
  guardsCancel(): boolean
  dispose(): void
}

function isImeKey(event: KeyboardEvent) {
  // Some engines report only the legacy IME code on the closing key.
  return event.isComposing || event.keyCode === 229
}

/** Observe composition until its closing keydown is consumed or its keyup arrives. */
export function observeComposition(document: Document): CompositionObserver {
  let composing = false
  let ended = false
  let guardedEscape = false
  const guarded = new WeakSet<KeyboardEvent>()
  const late = new WeakSet<KeyboardEvent>()
  const release = () => {
    ended = false
    guardedEscape = false
  }
  const start = () => {
    composing = true
    release()
  }
  const end = () => {
    composing = false
    ended = true
  }
  const blur = () => {
    composing = false
    release()
  }
  const keydown = (event: KeyboardEvent) => {
    const composingKey = composing || ended || isImeKey(event)
    if (composingKey) guarded.add(event)
    if (ended && !isImeKey(event)) late.add(event)
    ended = false
    guardedEscape = composingKey && event.key === 'Escape'
  }
  document.addEventListener('compositionstart', start, true)
  document.addEventListener('compositionend', end, true)
  document.addEventListener('keydown', keydown, true)
  document.addEventListener('keyup', release, true)
  document.addEventListener('pointerdown', release, true)
  document.addEventListener('focusin', release, true)
  document.defaultView?.addEventListener('blur', blur)
  return {
    guards(event) {
      // The browser would treat these late events as native submission, activation or dismissal.
      if (late.has(event) && (event.key === 'Enter' || event.key === 'Escape')) {
        event.preventDefault()
      }
      // Every handler in this event path receives the same answer.
      return guarded.has(event) || isImeKey(event)
    },
    guardsCancel: () => composing || guardedEscape,
    dispose() {
      document.removeEventListener('compositionstart', start, true)
      document.removeEventListener('compositionend', end, true)
      document.removeEventListener('keydown', keydown, true)
      document.removeEventListener('keyup', release, true)
      document.removeEventListener('pointerdown', release, true)
      document.removeEventListener('focusin', release, true)
      document.defaultView?.removeEventListener('blur', blur)
    },
  }
}

const observers = new WeakMap<Document, { users: number; observer: CompositionObserver }>()

export function useCompositionGuard(owner?: RefObject<HTMLElement | null>) {
  const observer = useRef<CompositionObserver | null>(null)
  useEffect(() => {
    const document = owner?.current?.ownerDocument ?? globalThis.document
    let entry = observers.get(document)
    if (!entry) {
      entry = { users: 0, observer: observeComposition(document) }
      observers.set(document, entry)
    }
    entry.users++
    observer.current = entry.observer
    return () => {
      observer.current = null
      if (--entry.users === 0) {
        entry.observer.dispose()
        observers.delete(document)
      }
    }
  }, [owner])

  const guards = useCallback((event: KeyboardEvent) => {
    return observer.current?.guards(event) ?? isImeKey(event)
  }, [])
  const guardsCancel = useCallback(() => observer.current?.guardsCancel() ?? false, [])
  return { guards, guardsCancel }
}
