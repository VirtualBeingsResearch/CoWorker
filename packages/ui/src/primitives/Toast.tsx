import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { usePortalContainer } from '../hooks/portal.js'
import css from './Toast.module.css'

type ToastMessage = { message: ReactNode; anchor?: HTMLElement }
type Notify = (toast: ToastMessage) => void
const ToastContext = createContext<Notify | null>(null)
const DISPLAY_MS = 5000

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toast, setToast] = useState<ToastMessage>()
  const notify = useCallback<Notify>((next) => setToast({ ...next }), [])
  const container = usePortalContainer(toast?.anchor ?? null)

  useEffect(() => {
    if (!toast) return
    const timeout = setTimeout(() => setToast(undefined), DISPLAY_MS)
    return () => clearTimeout(timeout)
  }, [toast])

  return (
    <ToastContext.Provider value={notify}>
      {children}
      {container &&
        createPortal(
          <div className={css.viewport} role="status" aria-atomic="true">
            {toast && <div className={css.toast}>{toast.message}</div>}
          </div>,
          container,
        )}
    </ToastContext.Provider>
  )
}

export function useToast() {
  const notify = useContext(ToastContext)
  if (!notify) throw new Error('useToast requires a ToastProvider')
  return notify
}
