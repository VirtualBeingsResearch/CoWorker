import { useCallback, useLayoutEffect, type RefObject } from 'react'
import {
  resolveSelectMenuLeft,
  resolveSelectMenuPlacement,
  resolveSelectMenuWidth,
} from '../primitives/selectMenu.js'

type ElementRef = RefObject<HTMLElement | null>
type AnchoredPopup = {
  container: HTMLElement | null
  anchorRef: ElementRef
  surfaceRef: ElementRef
  /** Omit when the surface itself scrolls. */
  listRef?: ElementRef
  /** Width floor for the menu, e.g. so a search field fits a narrow trigger. */
  minMenuWidth?: number
  /** Override the default height cap; available viewport space still wins. */
  maxHeight?: number
  content: unknown
  onAnchorClipped?: () => void
}

export function observeAnchorClipping(anchor: HTMLElement, onClipped: () => void) {
  const Observer = anchor.ownerDocument.defaultView?.IntersectionObserver
  if (!Observer) return
  const observer = new Observer((entries) => {
    if (entries.some((entry) => !entry.isIntersecting)) onClipped()
  })
  observer.observe(anchor)
  return () => observer.disconnect()
}

function setPixels(surface: HTMLElement, property: string, value: number) {
  const pixels = `${value}px`
  if (surface.style.getPropertyValue(property) !== pixels)
    surface.style.setProperty(property, pixels)
}

/**
 * The portal can cross clipping ancestors and enter a native dialog. Positioning needs
 * the anchor and visual viewport in the same pixel coordinates, plus the menu's wrapped
 * height at the trigger width. Lay out the hidden surface before its first paint or focus.
 */
export function useAnchoredPopup({
  container,
  anchorRef,
  surfaceRef,
  listRef,
  minMenuWidth,
  maxHeight,
  content,
  onAnchorClipped,
}: AnchoredPopup) {
  const place = useCallback(() => {
    const anchor = anchorRef.current
    const surface = surfaceRef.current
    const view = anchor?.ownerDocument.defaultView
    if (!anchor || !surface || !view) return

    const bounds = anchor.getBoundingClientRect()
    const viewport = view.visualViewport
    const offsetLeft = viewport?.offsetLeft ?? 0
    const offsetTop = viewport?.offsetTop ?? 0
    const width = viewport?.width ?? view.innerWidth
    const height = viewport?.height ?? view.innerHeight
    const menuWidth = resolveSelectMenuWidth({
      anchorWidth: bounds.width,
      viewportWidth: width,
      minWidth: minMenuWidth,
    })
    // Apply a changed width before reading wrapped rows. Geometry stays on this surface.
    setPixels(surface, '--cw-popup-width', menuWidth)
    const list = listRef?.current
    const heightCap =
      maxHeight ??
      (list ? Math.max(80, Math.min(340, height * 0.55)) : Math.min(340, Math.round(height * 0.4)))
    const menuHeight = list
      ? Math.max(0, surface.getBoundingClientRect().height - list.clientHeight) + list.scrollHeight
      : surface.scrollHeight + surface.offsetHeight - surface.clientHeight
    const visibleHeight = Math.min(menuHeight, heightCap)
    const vertical = resolveSelectMenuPlacement({
      anchorTop: bounds.top - offsetTop,
      anchorBottom: bounds.bottom - offsetTop,
      menuHeight: visibleHeight,
      viewportHeight: height,
    })
    setPixels(
      surface,
      '--cw-popup-left',
      offsetLeft +
        resolveSelectMenuLeft({
          anchorLeft: bounds.left - offsetLeft,
          menuWidth,
          viewportWidth: width,
        }),
    )
    setPixels(surface, '--cw-popup-top', offsetTop + vertical.top)
    setPixels(
      surface,
      '--cw-popup-max-height',
      Math.min(vertical.maxHeight, list ? visibleHeight : heightCap),
    )
    if (!surface.hasAttribute('data-cw-positioned')) surface.setAttribute('data-cw-positioned', '')
  }, [anchorRef, surfaceRef, listRef, minMenuWidth])

  // A filtered list can change scrollHeight without changing the capped border box.
  useLayoutEffect(() => {
    if (container) place()
  }, [container, content, place])

  useLayoutEffect(() => {
    const anchor = anchorRef.current
    const surface = surfaceRef.current
    const view = anchor?.ownerDocument.defaultView
    if (!container || !anchor || !surface || !view) return

    const viewport = view.visualViewport
    function onScroll(event: Event) {
      if (event.target !== surface && event.target !== listRef?.current) place()
    }
    const size = typeof ResizeObserver === 'function' ? new ResizeObserver(place) : undefined
    size?.observe(anchor)
    size?.observe(surface)
    const stopObservingClipping = onAnchorClipped
      ? observeAnchorClipping(anchor, onAnchorClipped)
      : undefined
    view.addEventListener('resize', place)
    view.addEventListener('scroll', onScroll, true)
    viewport?.addEventListener('resize', place)
    viewport?.addEventListener('scroll', place)
    return () => {
      size?.disconnect()
      stopObservingClipping?.()
      view.removeEventListener('resize', place)
      view.removeEventListener('scroll', onScroll, true)
      viewport?.removeEventListener('resize', place)
      viewport?.removeEventListener('scroll', place)
    }
  }, [anchorRef, surfaceRef, listRef, container, onAnchorClipped, place])
}
