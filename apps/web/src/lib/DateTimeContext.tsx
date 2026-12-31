import { createContext, useContext, useMemo, type ReactNode } from 'react'
import { createDateTimeHelpers, type DateTimeHelpers } from './dateTime'

const DEFAULT_HELPERS = createDateTimeHelpers('', undefined)
const DateTimeContext = createContext<DateTimeHelpers>(DEFAULT_HELPERS)

export function DateTimeProvider({
  serverTimezone = '',
  locale,
  children,
}: {
  readonly serverTimezone?: string
  readonly locale?: string
  readonly children: ReactNode
}) {
  const helpers = useMemo(
    () => createDateTimeHelpers(serverTimezone, locale),
    [serverTimezone, locale],
  )
  return <DateTimeContext.Provider value={helpers}>{children}</DateTimeContext.Provider>
}

export function useDateTime(): DateTimeHelpers {
  return useContext(DateTimeContext)
}
