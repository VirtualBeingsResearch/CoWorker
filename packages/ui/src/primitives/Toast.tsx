import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useReducer,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import { createPortal } from 'react-dom'
import { PortalContext } from '../hooks/portal.js'
import { useHintPosition } from '../hooks/hintPosition.js'
import css from './Toast.module.css'

type ToastMessage = { message: ReactNode; anchor?: HTMLElement }
type Notify = (toast: ToastMessage) => void
const ToastContext = createContext<Notify | null>(null)
const DISPLAY_MS = 5000
const MAX_TOASTS = 3

type QueuedToast = { id: number; anchor: HTMLElement | null; message: ReactNode }

// A dismissed tooltip position callback; toasts simply stay put when clipped.
function keepPosition() {}

export function ToastProvider({ children }: { children: ReactNode }) {
  const fallback = useContext(PortalContext)
  const [toasts, setToasts] = useState<QueuedToast[]>([])
  const sequence = useRef(0)
  const [, bump] = useReducer((count: number) => count + 1, 0)
  const notify = useCallback<Notify>((next) => {
    sequence.current += 1
    const entry: QueuedToast = {
      id: sequence.current,
      anchor: next.anchor ?? null,
      message: next.message,
    }
    // Newest last; the oldest visible toast yields its slot once the cap is hit.
    setToasts((current) => [...current, entry].slice(-MAX_TOASTS))
  }, [])
  const expire = useCallback((id: number) => {
    setToasts((current) => current.filter((toast) => toast.id !== id))
  }, [])

  // A dialog that closes must not swallow its remaining anchored toasts: the
  // capture-phase close event re-resolves every container on the next render.
  const anchor = toasts.find((toast) => toast.anchor)?.anchor
  useEffect(() => {
    if (!anchor) return
    const document = anchor.ownerDocument
    const onClose = () => bump()
    document.addEventListener('close', onClose, true)
    return () => document.removeEventListener('close', onClose, true)
  }, [anchor, bump])

  const plain = toasts.filter((toast) => !toast.anchor)
  const anchored = toasts.filter((toast) => toast.anchor)

  return (
    <ToastContext.Provider value={notify}>
      {children}
      {plain.length > 0 &&
        fallback &&
        createPortal(
          <div className={css.viewport} role="status">
            {plain.map((toast) => (
              <ToastCard key={toast.id} toast={toast} onExpire={expire} />
            ))}
          </div>,
          fallback,
        )}
      {anchored.map((toast) => {
        const dialog = toast.anchor?.closest<HTMLDialogElement>('dialog[open]')
        const container = dialog ?? fallback
        if (!container) return null
        return createPortal(
          <AnchoredToast key={toast.id} toast={toast} onExpire={expire} />,
          container,
        )
      })}
    </ToastContext.Provider>
  )
}

function ToastCard({ toast, onExpire }: { toast: QueuedToast; onExpire: (id: number) => void }) {
  useToastLifetime(toast.id, onExpire)
  // A keyed node replacement re-announces in the surrounding live region even
  // when the text is unchanged, so repeated actions are each heard.
  return <div className={css.toast}>{toast.message}</div>
}

function AnchoredToast({
  toast,
  onExpire,
}: {
  toast: QueuedToast
  onExpire: (id: number) => void
}) {
  useToastLifetime(toast.id, onExpire)
  const anchor = useRef<HTMLElement | null>(toast.anchor)
  const surface = useRef<HTMLDivElement>(null)
  const position = useHintPosition(anchor, surface, true, keepPosition)
  return (
    <div
      ref={surface}
      role="status"
      className={[css.toast, css.anchored].filter(Boolean).join(' ')}
      style={position ?? { visibility: 'hidden' }}
    >
      {toast.message}
    </div>
  )
}

function useToastLifetime(id: number, onExpire: (id: number) => void) {
  useEffect(() => {
    const timer = setTimeout(() => onExpire(id), DISPLAY_MS)
    return () => clearTimeout(timer)
  }, [id, onExpire])
}

export function useToast() {
  const notify = useContext(ToastContext)
  if (!notify) throw new Error('useToast requires a ToastProvider')
  return notify
}
