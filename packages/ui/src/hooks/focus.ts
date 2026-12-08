import { isFocusNavigation } from './input-modality.js'

const automaticFocus = new WeakMap<HTMLElement, () => void>()

/** Focus an automatic destination while keeping keyboard navigation feedback available. */
export function focusWithoutRing(element: HTMLElement, options?: FocusOptions) {
  automaticFocus.get(element)?.()
  function release() {
    element.removeAttribute('data-cw-automatic-focus')
    element.removeEventListener('blur', release)
    element.removeEventListener('keydown', onKey, true)
    automaticFocus.delete(element)
  }
  function onKey(event: KeyboardEvent) {
    if (isFocusNavigation(event)) release()
  }
  automaticFocus.set(element, release)
  element.setAttribute('data-cw-automatic-focus', '')
  element.addEventListener('blur', release)
  element.addEventListener('keydown', onKey, true)
  element.focus(options)
  if (!element.matches(':focus')) release()
}
