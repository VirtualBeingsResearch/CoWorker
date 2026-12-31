import { useCallback, useLayoutEffect, useRef, useState, type UIEvent } from 'react'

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
  const [atBottom, setAtBottom] = useState(true)
  const pendingPrepend = useRef<PrependSnapshot | undefined>(undefined)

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
        const nearBottom = node.scrollHeight - node.scrollTop - node.clientHeight < threshold
        following.current = nearBottom
        setAtBottom(nearBottom)
        return
      }
    }
    if (following.current) {
      node.scrollTop = node.scrollHeight
      setAtBottom(true)
    }
  }, [contentRevision, enabled, threshold, viewKey, windowSize])

  function onScroll(event: UIEvent<HTMLDivElement>) {
    if (!enabled) return
    const { scrollTop, scrollHeight, clientHeight } = event.currentTarget
    const nearBottom = scrollHeight - scrollTop - clientHeight < threshold
    following.current = nearBottom
    setAtBottom(nearBottom)
  }

  const setFollowing = useCallback((next: boolean) => {
    following.current = next
    if (next) setAtBottom(true)
  }, [])

  const scrollToBottom = useCallback(() => {
    const node = viewport.current
    following.current = true
    setAtBottom(true)
    if (node) node.scrollTop = node.scrollHeight
  }, [])

  const rememberPrepend = useCallback(
    (afterRestore?: (node: HTMLDivElement) => void) => {
      following.current = false
      setAtBottom(false)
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
    },
    [windowSize],
  )

  return { viewport, onScroll, atBottom, scrollToBottom, setFollowing, rememberPrepend }
}
