import { useLayoutEffect, type RefObject } from 'react'

type ActiveOptionScroll = {
  container: HTMLElement | null
  listRef: RefObject<HTMLElement | null>
  revealRef: RefObject<boolean>
  activeId: string | undefined
  content?: unknown
}

/** Scroll only the menu. scrollIntoView can also move the underlying page or modal. */
export function useActiveOptionScroll({
  container,
  listRef,
  revealRef,
  activeId,
  content,
}: ActiveOptionScroll) {
  useLayoutEffect(() => {
    const list = listRef.current
    if (!container || !list || !activeId || !revealRef.current) return
    const option = list.ownerDocument.getElementById(activeId)
    const view = list.ownerDocument.defaultView
    if (!view || !option || !list.contains(option)) return

    const bounds = option.getBoundingClientRect()
    const listTop = list.getBoundingClientRect().top + list.clientTop
    const style = view.getComputedStyle(list)
    const top = listTop + parseFloat(style.paddingTop)
    const bottom = listTop + list.clientHeight - parseFloat(style.paddingBottom)
    if (bounds.top < top) list.scrollTop += bounds.top - top
    else if (bounds.bottom > bottom) list.scrollTop += bounds.bottom - bottom
  }, [container, listRef, revealRef, activeId, content])
}
