import { useEffect, useRef, type RefObject } from 'react'

const DWELL_MS = 350

export function isForeground(): boolean {
  return document.visibilityState === 'visible' && document.hasFocus()
}

/** Observe messages on a mounted, visible timeline without changing its scroll container. */
export function useMessageExposure(
  surface: RefObject<HTMLDivElement | null>,
  selector: string,
  renderKey: string,
  enabled: boolean,
  onRead: (target: HTMLElement) => void,
) {
  const read = useRef(onRead)
  useEffect(() => {
    read.current = onRead
  }, [onRead])
  useEffect(() => {
    const root = surface.current
    if (!root || !enabled || typeof IntersectionObserver === 'undefined') return
    const controller = new AbortController()
    const { signal } = controller
    const exposed = new Map<Element, ReturnType<typeof setTimeout>>()
    const observer = new IntersectionObserver(
      (entries) => {
        for (const { target, isIntersecting } of entries) {
          clearTimeout(exposed.get(target))
          exposed.delete(target)
          if (!isIntersecting || !isForeground() || signal.aborted) continue
          exposed.set(
            target,
            setTimeout(() => {
              exposed.delete(target)
              if (!signal.aborted && isForeground() && target.getClientRects().length) {
                read.current(target as HTMLElement)
              }
            }, DWELL_MS),
          )
        }
      },
      { threshold: 0.2 },
    )
    function stop() {
      observer.disconnect()
      observer.takeRecords()
      for (const timer of exposed.values()) clearTimeout(timer)
      exposed.clear()
    }
    function begin() {
      stop()
      if (isForeground()) root?.querySelectorAll(selector).forEach((node) => observer.observe(node))
    }
    document.addEventListener('visibilitychange', begin, { signal })
    window.addEventListener('focus', begin, { signal })
    window.addEventListener('blur', stop, { signal })
    begin()
    return () => {
      controller.abort()
      stop()
    }
  }, [surface, selector, renderKey, enabled])
}
