/**
 * Chrome slots the Hub shell renders outside a page body: the muted description
 * beside the topbar title, the subject switcher chip, page-level actions, and the
 * tab row under the topbar. A page publishes them instead of rebuilding the same
 * bars inside the content canvas.
 */
import { createContext, useContext, useEffect, useId, useMemo, type ReactNode } from 'react'

export type HubChrome = {
  description?: ReactNode
  subject?: ReactNode
  actions?: ReactNode
  tabs?: ReactNode
  banner?: ReactNode
}

type PageChromeValue = {
  publish: (owner: string, chrome: HubChrome | null) => void
  /** In-app navigation that runs the shell's unsaved-changes guard. */
  navigate: (href: string) => void
}

const PageChromeContext = createContext<PageChromeValue | null>(null)

export function PageChromeProvider({
  publish,
  navigate,
  children,
}: {
  publish: (owner: string, chrome: HubChrome | null) => void
  navigate: (href: string) => void
  children: ReactNode
}) {
  const value = useMemo(() => ({ publish, navigate }), [publish, navigate])
  return <PageChromeContext.Provider value={value}>{children}</PageChromeContext.Provider>
}

/**
 * Publishes this page's chrome to the shell for as long as the page is mounted.
 * Pass the values the chrome renders from as `deps`, like a effect dependency list.
 */
export function usePageChrome(chrome: HubChrome | null, deps: unknown[]) {
  const context = useContext(PageChromeContext)
  const owner = useId()
  useEffect(() => {
    if (!context) return
    context.publish(owner, chrome)
    return () => context.publish(owner, null)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [context, owner, ...deps])
}

/** The shell's guarded in-app navigation, for pages that route from their own controls. */
export function useHubNavigate() {
  const context = useContext(PageChromeContext)
  return (
    context?.navigate ??
    ((href: string) => {
      window.location.assign(href)
    })
  )
}

export type HubTab<T extends string> = { id: T; label: string; count?: number | string }

/**
 * The full-width tab row under the topbar: underline tabs with an optional
 * count, matching the Hub design's section tabs.
 */
export function HubTabs<T extends string>({
  items,
  value,
  onChange,
  label,
}: {
  items: readonly HubTab<T>[]
  value: T
  onChange: (next: T) => void
  label: string
}) {
  const id = useId()
  return (
    <div className="hub-tabs" role="tablist" aria-label={label}>
      {items.map((item) => (
        <button
          key={item.id}
          id={`${id}-${item.id}`}
          type="button"
          role="tab"
          aria-selected={value === item.id}
          tabIndex={value === item.id ? 0 : -1}
          className={value === item.id ? 'hub-tab active' : 'hub-tab'}
          onClick={() => onChange(item.id)}
        >
          <span>{item.label}</span>
          {item.count !== undefined && item.count !== '' && <b>{item.count}</b>}
        </button>
      ))}
    </div>
  )
}
