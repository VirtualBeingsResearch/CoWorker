import { createContext, useCallback, useContext, useEffect, useRef, useState, type MouseEvent as ReactMouseEvent } from 'react';
import { t } from '../i18n/admin';
import { toAbsoluteIso } from '../lib/dateTime';
import { DEFAULT_SECTION_BY_WORKSPACE, sectionFromLocation, sectionHref, workspaceForSection, type Section, type Workspace } from './adminNavigation';

export const NavigationGuardContext = createContext<(owner: string, dirty: boolean) => void>(() => undefined);

export function useNavigationGuard(owner: string, dirty: boolean) {
  const report = useContext(NavigationGuardContext);
  useEffect(() => {
    report(owner, dirty);
    return () => report(owner, false);
  }, [dirty, owner, report]);
}

export function useAdminNavigation() {
  const [section, setSection] = useState<Section>(sectionFromLocation);
  const dirtyOwners = useRef(new Set<string>());
  const sectionRef = useRef(section);
  const lastSectionByWorkspace = useRef<Record<Workspace, Section>>({ ...DEFAULT_SECTION_BY_WORKSPACE });
  const acceptedLocation = useRef(`${window.location.pathname}${window.location.search}${window.location.hash}`);
  const reportNavigationDirty = useCallback((owner: string, dirty: boolean) => {
    if (dirty) dirtyOwners.current.add(owner);
    else dirtyOwners.current.delete(owner);
  }, []);
  const confirmNavigation = useCallback(() => (
    dirtyOwners.current.size === 0 || window.confirm(t('当前页面有未保存修改，确定离开？'))
  ), []);
  useEffect(() => {
    const syncSection = () => {
      const next = sectionFromLocation();
      if (next !== sectionRef.current && !confirmNavigation()) {
        window.history.pushState({}, '', acceptedLocation.current);
        return;
      }
      sectionRef.current = next;
      acceptedLocation.current = `${window.location.pathname}${window.location.search}${window.location.hash}`;
      setSection(next);
    };
    window.addEventListener('popstate', syncSection);
    return () => window.removeEventListener('popstate', syncSection);
  }, [confirmNavigation]);
  useEffect(() => {
    const warnAboutUnsavedChanges = (event: BeforeUnloadEvent) => {
      if (dirtyOwners.current.size > 0) event.preventDefault();
    };
    window.addEventListener('beforeunload', warnAboutUnsavedChanges);
    return () => window.removeEventListener('beforeunload', warnAboutUnsavedChanges);
  }, []);
  const currentWorkspace = workspaceForSection(section);
  useEffect(() => {
    lastSectionByWorkspace.current[currentWorkspace.id] = section;
  }, [currentWorkspace.id, section]);
  const navigate = useCallback((next: Section) => {
    if (next === sectionRef.current || !confirmNavigation()) return;
    const href = sectionHref(next);
    window.history.pushState({}, '', href);
    sectionRef.current = next;
    lastSectionByWorkspace.current[workspaceForSection(next).id] = next;
    acceptedLocation.current = href;
    setSection(next);
    window.scrollTo(0, 0);
  }, [confirmNavigation]);
  const openRuntimeLogs = useCallback((startTime = '', endTime = '', eventType = '') => {
    if (!confirmNavigation()) return;
    const url = new URL(window.location.href);
    url.searchParams.set('section', 'runtime');
    url.searchParams.set('runtime_tab', 'logs');
    if (startTime && endTime) {
      url.searchParams.set('log_start', toAbsoluteIso(startTime));
      url.searchParams.set('log_end', toAbsoluteIso(endTime));
    } else {
      url.searchParams.delete('log_start');
      url.searchParams.delete('log_end');
    }
    if (eventType) url.searchParams.set('log_type', eventType);
    else url.searchParams.delete('log_type');
    ['log_seq', 'log_q', 'log_seq_start', 'log_seq_end', 'log_cursor'].forEach(key => url.searchParams.delete(key));
    const currentSubject = url.searchParams.get('subject') || '';
    if (currentSubject === 'all' || currentSubject === 'main') {
      url.searchParams.delete('subject');
    }
    url.searchParams.delete('group');
    url.searchParams.delete('source');
    const href = `${url.pathname}${url.search}${url.hash}`;
    window.history.pushState({}, '', href);
    sectionRef.current = 'runtime';
    lastSectionByWorkspace.current.operations = 'runtime';
    acceptedLocation.current = href;
    setSection('runtime');
    window.scrollTo(0, 0);
  }, [confirmNavigation]);
  const onSectionLinkClick = useCallback((event: ReactMouseEvent<HTMLAnchorElement>, next: Section) => {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    navigate(next);
  }, [navigate]);

  function clearDirtyOwners() {
    dirtyOwners.current.clear();
  }

  return {
    section,
    lastSectionByWorkspace: lastSectionByWorkspace.current,
    reportNavigationDirty,
    confirmNavigation,
    clearDirtyOwners,
    navigate,
    openRuntimeLogs,
    onSectionLinkClick,
  };
}
