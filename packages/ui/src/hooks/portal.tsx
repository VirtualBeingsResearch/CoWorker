import { createContext, useContext, type ReactNode } from 'react'

/** Exported so surface providers (toasts) can resolve the same mount point. */
export const PortalContext = createContext<HTMLElement | null>(null)

export function PortalProvider({
  container,
  children,
}: {
  container: HTMLElement | null
  children: ReactNode
}) {
  return <PortalContext.Provider value={container}>{children}</PortalContext.Provider>
}

export function usePortalContainer(anchor: HTMLElement | null) {
  const surface = useContext(PortalContext)
  // The browser puts modal dialogs in its top layer. A portal beside the dialog
  // would be covered by its backdrop and excluded from the dialog's focus scope.
  return anchor?.closest<HTMLDialogElement>('dialog[open]') ?? surface
}
