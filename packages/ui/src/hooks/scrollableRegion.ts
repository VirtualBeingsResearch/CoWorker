import { useEffect, useRef } from 'react'

type AccessibleName = { label: string; labelledBy?: never } | { label?: never; labelledBy: string }

/** CSS handles overflow. The DOM measurement only gives keyboard users access to actual overflow. */
export function useScrollableRegion({ label, labelledBy }: AccessibleName) {
  const viewport = useRef<HTMLDivElement>(null)
  const content = useRef<HTMLTableElement>(null)

  useEffect(() => {
    const element = viewport.current
    if (!element || !content.current) return

    function update(scroller: HTMLDivElement) {
      const overflowing = scroller.scrollWidth > scroller.clientWidth
      if (overflowing) {
        scroller.setAttribute('tabindex', '0')
        scroller.setAttribute('role', 'region')
      } else {
        scroller.removeAttribute('tabindex')
        scroller.removeAttribute('role')
      }
      if (overflowing && label) scroller.setAttribute('aria-label', label)
      else scroller.removeAttribute('aria-label')
      if (overflowing && labelledBy) scroller.setAttribute('aria-labelledby', labelledBy)
      else scroller.removeAttribute('aria-labelledby')
    }

    update(element)
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => update(element))
    observer.observe(element)
    observer.observe(content.current)
    return () => observer.disconnect()
  }, [label, labelledBy])

  return { viewport, content }
}
