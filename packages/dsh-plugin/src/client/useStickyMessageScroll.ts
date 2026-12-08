import { useLayoutEffect, useRef, type UIEvent } from 'react'

type Options = {
  enabled?: boolean
  threshold: number
  viewKey?: string
  windowSize?: number
}

type PrependSnapshot = {
  node: HTMLDivElement
  height: number
  top: number
  windowSize: number | undefined
  afterRestore?: (node: HTMLDivElement) => void
}

/** Scroll following depends on the user's last position and the new DOM's actual height. */
export function useStickyMessageScroll(
  contentRevision: unknown,
  { enabled = true, threshold, viewKey, windowSize }: Options,
) {
  const viewport = useRef<HTMLDivElement>(null)
  const following = useRef(true)
  const pendingPrepend = useRef<PrependSnapshot>()

  useLayoutEffect(() => {
    const node = viewport.current
    if (!node || !enabled) return

    // Restore before paint once the expanded window has committed.
    const snapshot = pendingPrepend.current
    if (snapshot && snapshot.windowSize !== windowSize) {
      pendingPrepend.current = undefined
      if (snapshot.node === node) {
        node.scrollTop = snapshot.top + node.scrollHeight - snapshot.height
        snapshot.afterRestore?.(node)
        return
      }
    }
    if (following.current) node.scrollTop = node.scrollHeight
  }, [contentRevision, enabled, viewKey, windowSize])

  function onScroll(event: UIEvent<HTMLDivElement>) {
    if (!enabled) return
    const { scrollTop, scrollHeight, clientHeight } = event.currentTarget
    following.current = scrollHeight - scrollTop - clientHeight < threshold
  }

  function setFollowing(next: boolean) {
    following.current = next
  }

  function rememberPrepend(afterRestore?: (node: HTMLDivElement) => void) {
    following.current = false
    const node = viewport.current
    if (node) {
      pendingPrepend.current = {
        node,
        height: node.scrollHeight,
        top: node.scrollTop,
        windowSize,
        afterRestore,
      }
    }
  }

  return { viewport, onScroll, setFollowing, rememberPrepend }
}
