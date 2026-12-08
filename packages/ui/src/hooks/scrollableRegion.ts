import { useEffect, useRef } from 'react'

type AccessibleName = { label: string; labelledBy?: never } | { label?: never; labelledBy: string }

/** CSS handles overflow. The DOM measurement only gives keyboard users access to actual overflow. */
export function useScrollableRegion<
  Viewport extends HTMLElement = HTMLDivElement,
  Content extends HTMLElement = HTMLTableElement,
>({ label, labelledBy }: AccessibleName, axis: 'horizontal' | 'both' = 'horizontal') {
  const viewport = useRef<Viewport>(null)
  const content = useRef<Content>(null)

  useEffect(() => {
    const scroller = viewport.current
    if (!scroller || !content.current) return
    const element = scroller

    function update() {
      const overflowing =
        element.scrollWidth > element.clientWidth ||
        (axis === 'both' && element.scrollHeight > element.clientHeight)
      if (overflowing) {
        element.setAttribute('tabindex', '0')
        element.setAttribute('role', 'region')
      } else {
        element.removeAttribute('tabindex')
        element.removeAttribute('role')
      }
      if (overflowing && label) element.setAttribute('aria-label', label)
      else element.removeAttribute('aria-label')
      if (overflowing && labelledBy) element.setAttribute('aria-labelledby', labelledBy)
      else element.removeAttribute('aria-labelledby')
    }

    update()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(update)
    observer.observe(element)
    observer.observe(content.current)
    return () => observer.disconnect()
  }, [axis, label, labelledBy])

  return { viewport, content }
}
