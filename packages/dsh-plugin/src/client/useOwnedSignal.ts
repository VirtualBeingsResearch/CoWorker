import { useEffect, useRef } from 'react'

/** One abort controller per mounted consumer: async work started inside the
    component is cancelled when it unmounts. */
export function useOwnedSignal() {
  const scope = useRef<AbortController | null>(null)
  useEffect(() => {
    const controller = new AbortController()
    scope.current = controller
    return () => {
      scope.current = null
      controller.abort()
    }
  }, [])
  return scope
}
