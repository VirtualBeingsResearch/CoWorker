const navigationKeys = new Set(['Tab', 'Home', 'End', 'PageUp', 'PageDown'])

export function isFocusNavigation(event: KeyboardEvent) {
  return (
    !event.isComposing &&
    !event.ctrlKey &&
    !event.altKey &&
    !event.metaKey &&
    (navigationKeys.has(event.key) || event.key.startsWith('Arrow'))
  )
}

/** The standalone Web document owns this listener. DSH publishes the same attribute. */
export function installInputModality(window: Window) {
  const root = window.document.documentElement
  let pendingKeyFocus: EventTarget | undefined
  const setKeyboard = () => {
    root.dataset.inputModality = 'keyboard'
  }
  const reset = () => {
    pendingKeyFocus = undefined
  }
  const onPointer = () => {
    reset()
    root.dataset.inputModality = 'pointer'
  }
  const onKey = (event: KeyboardEvent) => {
    reset()
    if (event.isComposing || event.ctrlKey || event.altKey || event.metaKey) return
    if (isFocusNavigation(event)) setKeyboard()
    else if (event.key === 'Enter' || event.key === ' ') pendingKeyFocus = event.composedPath()[0]
  }
  const onFocus = (event: FocusEvent) => {
    if (pendingKeyFocus === undefined || event.composedPath()[0] === pendingKeyFocus) return
    reset()
    setKeyboard()
  }
  window.addEventListener('pointerdown', onPointer, true)
  window.addEventListener('keydown', onKey, true)
  window.addEventListener('focusin', onFocus, true)
  window.addEventListener('blur', reset)
  return () => {
    window.removeEventListener('pointerdown', onPointer, true)
    window.removeEventListener('keydown', onKey, true)
    window.removeEventListener('focusin', onFocus, true)
    window.removeEventListener('blur', reset)
    delete root.dataset.inputModality
  }
}
