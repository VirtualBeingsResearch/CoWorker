import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import { focusWithoutRing } from '../hooks/focus.js'
import { ConfirmDialog, type ConfirmDialogInput } from './Actions.js'

export type ConfirmOptions = {
  title: ReactNode
  description?: ReactNode
  children?: ReactNode
  tone?: 'danger' | 'primary'
  confirmLabel?: ReactNode
  cancelLabel?: ReactNode
  confirmInput?: ConfirmDialogInput
  /** Initial static error copy; a failing async onConfirm overrides it. */
  error?: ReactNode
  /** Runs while the dialog shows busy state; resolve closes and returns true,
      reject keeps the dialog open with the formatted error inline. */
  onConfirm?: () => void | Promise<void>
  /** Per-call error formatter; wins over ConfirmProvider defaults.formatError. */
  formatError?: (error: unknown) => ReactNode
}

export type ConfirmDefaults = {
  cancelLabel: ReactNode
  confirmLabel: ReactNode
  /** Formats a thrown async error as user-facing copy, keeping natural
      language out of the shared layer. */
  formatError?: (error: unknown) => ReactNode
}

type Request = ConfirmOptions & {
  key: number
  resolve: (confirmed: boolean) => void
}

const ConfirmContext = createContext<((options: ConfirmOptions) => Promise<boolean>) | null>(null)

/** Imperative confirmation dialogs with a queue. The provider owns the busy
    lock and the runtime error loop; hosts inject all natural-language copy. */
export function ConfirmProvider({
  defaults,
  children,
}: {
  defaults: ConfirmDefaults
  children: ReactNode
}) {
  const [queue, setQueue] = useState<Request[]>([])
  const queueRef = useRef<Request[]>([])
  queueRef.current = queue
  const sequence = useRef(0)
  const busyRef = useRef(false)
  const mountedRef = useRef(true)
  const opener = useRef<HTMLElement | null>(null)
  const current = queue[0]
  const [busy, setBusy] = useState(false)
  const [runtimeError, setRuntimeError] = useState<ReactNode>(undefined)

  const confirm = useCallback((options: ConfirmOptions) => {
    sequence.current += 1
    const key = sequence.current
    // Record the opener at call time: the dialog's showModal would otherwise
    // have already moved focus before any mount effect could look.
    opener.current ??= (globalThis.document?.activeElement as HTMLElement | null) ?? null
    return new Promise<boolean>((resolve) => {
      setQueue((existing) => [...existing, { ...options, key, resolve }])
    })
  }, [])

  const settle = useCallback((requestKey: number, confirmed: boolean) => {
    const request = queueRef.current[0]
    if (!request || request.key !== requestKey) return
    busyRef.current = false
    if (mountedRef.current) {
      setBusy(false)
      setRuntimeError(undefined)
      setQueue((existing) => existing.filter((entry) => entry.key !== requestKey))
    }
    request.resolve(confirmed)
  }, [])

  const runConfirm = useCallback(
    async (requestKey: number) => {
      const request = queueRef.current[0]
      if (!request || request.key !== requestKey || busyRef.current) return
      setRuntimeError(undefined)
      if (!request.onConfirm) {
        settle(requestKey, true)
        return
      }
      busyRef.current = true
      setBusy(true)
      try {
        await request.onConfirm()
        settle(requestKey, true)
      } catch (caught) {
        busyRef.current = false
        if (!mountedRef.current) return
        setBusy(false)
        setRuntimeError(
          request.formatError?.(caught) ??
            defaults.formatError?.(caught) ??
            (caught instanceof Error && caught.message ? caught.message : String(caught)),
        )
      }
    },
    [defaults, settle],
  )

  // A queue entry resolves to false when its dialog is dismissed.
  useEffect(() => {
    if (current) return
    const target = opener.current
    opener.current = null
    if (target?.isConnected && target.ownerDocument.activeElement === target.ownerDocument.body)
      focusWithoutRing(target)
  }, [current])

  // Unmounting must never leave callers awaiting forever.
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      for (const request of queueRef.current) request.resolve(false)
    }
  }, [])

  return (
    <ConfirmContext.Provider value={confirm}>
      {children}
      {current && (
        <ConfirmDialog
          key={current.key}
          title={current.title}
          description={current.description}
          tone={current.tone}
          confirmLabel={current.confirmLabel ?? defaults.confirmLabel}
          cancelLabel={current.cancelLabel ?? defaults.cancelLabel}
          confirmInput={current.confirmInput}
          error={runtimeError ?? current.error}
          busy={busy}
          onConfirm={() => void runConfirm(current.key)}
          onDismiss={() => settle(current.key, false)}
        >
          {current.children}
        </ConfirmDialog>
      )}
    </ConfirmContext.Provider>
  )
}

/** Resolves true when the flow confirmed (including a successful async
    onConfirm) and false when dismissed, queued-out, or unmounted. */
export function useConfirm() {
  const confirm = useContext(ConfirmContext)
  if (!confirm) throw new Error('useConfirm requires a ConfirmProvider')
  return confirm
}
