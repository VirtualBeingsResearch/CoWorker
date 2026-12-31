import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
} from 'react'
import { useAdminI18n } from '../i18n/admin'
import { useDateTime } from '../lib/DateTimeContext'
import { useConfirm } from '@coworker/ui/patterns'
import {
  DEFAULT_SECTION_BY_WORKSPACE,
  resolveLegacySectionRedirect,
  sectionFromLocation,
  sectionHref,
  sectionPath,
  workspaceForSection,
  type Section,
  type Workspace,
} from './adminNavigation'
import {
  ensureAdminHistoryIndex,
  pushAdminHistory,
  readAdminHistoryIndex,
  replaceAdminHistory,
} from './adminHistory'

export const NavigationGuardContext = createContext<(owner: string, dirty: boolean) => void>(
  () => undefined,
)

export function useNavigationGuard(owner: string, dirty: boolean) {
  const report = useContext(NavigationGuardContext)
  useEffect(() => {
    report(owner, dirty)
    return () => report(owner, false)
  }, [dirty, owner, report])
}

const currentLocation = () =>
  `${window.location.pathname}${window.location.search}${window.location.hash}`

export function useAdminNavigation(options?: { readonly isExternalDirty?: () => boolean }) {
  const { toAbsoluteIso } = useDateTime()
  const { t } = useAdminI18n()
  const tRef = useRef(t)
  useEffect(() => {
    tRef.current = t
  }, [t])
  const toAbsoluteIsoRef = useRef(toAbsoluteIso)
  useEffect(() => {
    toAbsoluteIsoRef.current = toAbsoluteIso
  }, [toAbsoluteIso])
  const request = useConfirm()
  const [section, setSection] = useState<Section>(sectionFromLocation)
  const [href, setHref] = useState(() => window.location.href)
  const dirtyOwners = useRef(new Set<string>())
  const isExternalDirtyRef = useRef(options?.isExternalDirty)
  useEffect(() => {
    isExternalDirtyRef.current = options?.isExternalDirty
  }, [options?.isExternalDirty])
  const sectionRef = useRef(section)
  const lastSectionByWorkspace = useRef<Record<Workspace, Section>>({
    ...DEFAULT_SECTION_BY_WORKSPACE,
  })
  const acceptedLocation = useRef(currentLocation())
  // History-stack bookkeeping: which entry the app accepted, whether a bounce
  // is in flight, and whether a confirmed move may pass the guard.
  const acceptedIdxRef = useRef(0)
  const revertingRef = useRef(false)
  const skipGuardRef = useRef(false)
  const pendingPopRef = useRef(false)
  const pendingNavigateRef = useRef(false)
  const hasDirtyState = useCallback(
    () => dirtyOwners.current.size > 0 || Boolean(isExternalDirtyRef.current?.()),
    [],
  )
  const reportNavigationDirty = useCallback((owner: string, dirty: boolean) => {
    if (dirty) dirtyOwners.current.add(owner)
    else dirtyOwners.current.delete(owner)
  }, [])
  const confirmNavigation = useCallback(async () => {
    if (!hasDirtyState()) return true
    return request({
      title: tRef.current('common.this_page_has_unsaved_changes_leave_anyway'),
      tone: 'primary',
      confirmLabel: tRef.current('common.leave'),
    })
  }, [hasDirtyState, request])

  useEffect(() => {
    const legacyTarget = resolveLegacySectionRedirect(window.location.href)
    if (legacyTarget) {
      replaceAdminHistory(legacyTarget)
      acceptedLocation.current = legacyTarget
      setHref(window.location.href)
    }
    acceptedIdxRef.current = ensureAdminHistoryIndex()
    const syncSection = (event: PopStateEvent) => {
      const legacyRedirect = resolveLegacySectionRedirect(window.location.href)
      if (legacyRedirect) {
        replaceAdminHistory(legacyRedirect)
      }
      const current = currentLocation()
      if (revertingRef.current) {
        // A bounce produced this popstate; absorb it silently.
        revertingRef.current = false
        event.stopImmediatePropagation()
        return
      }
      const accept = () => {
        skipGuardRef.current = false
        acceptedIdxRef.current = readAdminHistoryIndex() ?? ensureAdminHistoryIndex()
        acceptedLocation.current = current
        const next = sectionFromLocation()
        sectionRef.current = next
        setSection(next)
        setHref(window.location.href)
      }
      if (skipGuardRef.current || !hasDirtyState() || current === acceptedLocation.current) {
        accept()
        return
      }
      // Leaving an accepted entry while dirty: bounce the stack pointer back to
      // the accepted entry first, then ask. Cancelling therefore leaves no
      // duplicated history entries behind.
      event.stopImmediatePropagation()
      const targetIdx = readAdminHistoryIndex()
      const delta = targetIdx !== null ? targetIdx - acceptedIdxRef.current : null
      const fallbackTarget = current
      if (delta !== null && delta !== 0) {
        revertingRef.current = true
        window.history.go(-delta)
      } else {
        // Unknown entry or same-index hash navigation: rewrite back to accepted.
        replaceAdminHistory(acceptedLocation.current)
      }
      if (pendingPopRef.current) return
      pendingPopRef.current = true
      void (async () => {
        try {
          const ok = await confirmNavigation()
          if (!ok) return
          skipGuardRef.current = true
          if (delta !== null && delta !== 0) {
            if (readAdminHistoryIndex() === acceptedIdxRef.current) {
              window.history.go(delta)
            } else {
              // The bounce had not landed yet and the pointer already sits on
              // the target; accept it directly.
              revertingRef.current = false
              accept()
            }
          } else {
            replaceAdminHistory(fallbackTarget)
            accept()
            window.dispatchEvent(new PopStateEvent('popstate'))
          }
        } finally {
          pendingPopRef.current = false
        }
      })()
    }
    window.addEventListener('popstate', syncSection, true)
    return () => window.removeEventListener('popstate', syncSection, true)
  }, [confirmNavigation, hasDirtyState])
  useEffect(() => {
    const warnAboutUnsavedChanges = (event: BeforeUnloadEvent) => {
      if (hasDirtyState()) event.preventDefault()
    }
    window.addEventListener('beforeunload', warnAboutUnsavedChanges)
    return () => window.removeEventListener('beforeunload', warnAboutUnsavedChanges)
  }, [hasDirtyState])
  const currentWorkspace = workspaceForSection(section)
  useEffect(() => {
    lastSectionByWorkspace.current[currentWorkspace.id] = section
  }, [currentWorkspace.id, section])
  const navigateHref = useCallback(
    (href: string) => {
      const nextUrl = new URL(href, window.location.href)
      const normalized = `${nextUrl.pathname}${nextUrl.search}${nextUrl.hash}`
      const current = currentLocation()
      const samePageHash =
        nextUrl.pathname === window.location.pathname &&
        nextUrl.search === window.location.search &&
        Boolean(nextUrl.hash)
      if (samePageHash) {
        if (normalized !== current) {
          acceptedIdxRef.current = pushAdminHistory(normalized)
          acceptedLocation.current = normalized
          setHref(nextUrl.href)
        }
        window.dispatchEvent(new Event('hashchange'))
        return
      }
      if (normalized === current || pendingNavigateRef.current) return
      pendingNavigateRef.current = true
      void (async () => {
        try {
          if (!(await confirmNavigation())) return
          acceptedIdxRef.current = pushAdminHistory(normalized)
          const next = sectionFromLocation(nextUrl.href)
          sectionRef.current = next
          lastSectionByWorkspace.current[workspaceForSection(next).id] = next
          acceptedLocation.current = normalized
          setSection(next)
          setHref(nextUrl.href)
          // Downstream listeners (tab drafts) key off popstate.
          window.dispatchEvent(new PopStateEvent('popstate'))
          window.scrollTo(0, 0)
        } finally {
          pendingNavigateRef.current = false
        }
      })()
    },
    [confirmNavigation],
  )
  const navigate = useCallback(
    (next: Section) => {
      if (next === sectionRef.current && window.location.pathname === sectionPath(next)) return
      navigateHref(sectionHref(next))
    },
    [navigateHref],
  )
  const openRuntimeLogs = useCallback(
    (startTime = '', endTime = '', eventType = '') => {
      const url = new URL(window.location.href)
      url.pathname = sectionPath('runtime')
      url.searchParams.delete('section')
      url.searchParams.set('runtime_tab', 'logs')
      if (startTime && endTime) {
        url.searchParams.set('log_start', toAbsoluteIsoRef.current(startTime))
        url.searchParams.set('log_end', toAbsoluteIsoRef.current(endTime))
      } else {
        url.searchParams.delete('log_start')
        url.searchParams.delete('log_end')
      }
      if (eventType) url.searchParams.set('log_type', eventType)
      else url.searchParams.delete('log_type')
      ;['log_seq', 'log_q', 'log_seq_start', 'log_seq_end', 'log_cursor'].forEach((key) =>
        url.searchParams.delete(key),
      )
      const currentSubject = url.searchParams.get('subject') || ''
      if (currentSubject === 'all' || currentSubject === 'main') {
        url.searchParams.delete('subject')
      }
      url.searchParams.delete('group')
      url.searchParams.delete('source')
      navigateHref(`${url.pathname}${url.search}${url.hash}`)
    },
    [navigateHref],
  )
  const onSectionLinkClick = useCallback(
    (event: ReactMouseEvent<HTMLAnchorElement>, next: Section) => {
      if (
        event.defaultPrevented ||
        event.button !== 0 ||
        event.metaKey ||
        event.ctrlKey ||
        event.shiftKey ||
        event.altKey
      )
        return
      event.preventDefault()
      navigate(next)
    },
    [navigate],
  )

  function clearDirtyOwners() {
    dirtyOwners.current.clear()
  }

  return {
    section,
    href,
    lastSectionByWorkspace: lastSectionByWorkspace.current,
    reportNavigationDirty,
    confirmNavigation,
    clearDirtyOwners,
    navigate,
    navigateHref,
    openRuntimeLogs,
    onSectionLinkClick,
  }
}
