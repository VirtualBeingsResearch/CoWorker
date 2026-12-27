import { useLayoutEffect, useState, type CSSProperties, type RefObject } from 'react'
import { observeAnchorClipping } from './anchoredPopup.js'

const EDGE = 8
const GAP = 6

export function useHintPosition(
  anchor: RefObject<HTMLElement | null>,
  panel: RefObject<HTMLElement | null>,
  visible: boolean,
  onAnchorClipped: () => void,
) {
  const [position, setPosition] = useState<CSSProperties>()

  useLayoutEffect(() => {
    const trigger = anchor.current
    const layer = panel.current
    if (!visible || !trigger || !layer) return
    const document = trigger.ownerDocument
    const view = document.defaultView
    if (!view) return

    function update() {
      if (!trigger || !layer) return
      const rect = trigger.getBoundingClientRect()
      const { clientWidth: width, clientHeight: height } = document.documentElement
      const below = height - rect.bottom - EDGE - GAP
      const above = rect.top - EDGE - GAP
      const openAbove = below < layer.scrollHeight && above > below
      const maxHeight = Math.max(0, openAbove ? above : below)
      const top = openAbove
        ? Math.max(EDGE, rect.top - GAP - layer.offsetHeight)
        : rect.bottom + GAP
      const left = Math.max(EDGE, Math.min(rect.left, width - EDGE - layer.offsetWidth))
      const visibility =
        rect.bottom <= 0 ||
        rect.top >= height ||
        rect.right <= 0 ||
        rect.left >= width ||
        !rect.width ||
        !rect.height
          ? 'hidden'
          : 'visible'
      setPosition({ top, left, maxHeight, visibility })
    }

    const observer = new ResizeObserver(update)
    observer.observe(trigger)
    observer.observe(layer)
    const stopObservingClipping = observeAnchorClipping(trigger, onAnchorClipped)
    document.addEventListener('scroll', update, true)
    view.addEventListener('resize', update)
    update()
    return () => {
      observer.disconnect()
      stopObservingClipping?.()
      document.removeEventListener('scroll', update, true)
      view.removeEventListener('resize', update)
    }
  }, [anchor, panel, visible, onAnchorClipped])

  return position
}
