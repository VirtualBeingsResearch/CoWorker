import { useEffect, useState, type MouseEvent, type ReactNode } from 'react';
import { CommandPalette } from '@coworker/ui/patterns';
import { Button, SearchField } from '@coworker/ui/primitives';
import { Activity, BarChart3, Brain, ChevronLeft, ChevronRight, Fingerprint, HeartPulse, LogOut, Network, Settings2, Sparkles } from 'lucide-react';
import { AdminLanguageSwitch, t, tr } from '../i18n/admin';
import { NAV, sectionHref, type Section } from './adminNavigation';

export type LifeState = 'live' | 'resting' | 'paused' | 'degraded' | 'quiet';

type AdminShellProps = {
  name: string;
  language: string;
  lifeState: LifeState;
  section: Section;
  href: string;
  platformUrl?: string | null;
  onNavigate: (next: Section) => void;
  onNavigateHref: (href: string) => void;
  onSectionLinkClick: (event: MouseEvent<HTMLAnchorElement>, next: Section) => void;
  onLogout: () => void;
  children: ReactNode;
  titleContent?: ReactNode;
};

const PRIMARY = [
  ['overview', 'web.hub.overview', HeartPulse],
  ['usage', 'web.hub.analytics', BarChart3],
  ['runtime', 'web.hub.runtime', Activity],
  ['memory', 'web.hub.memory', Brain],
  ['sprites', 'web.hub.sprites', Sparkles],
  ['attention', 'web.hub.network', Network],
] as const;

const SETTINGS_GROUPS = [
  { label: 'web.hub.model_routing', links: [['models', null, 'web.hub.model_orchestration'], ['settings', 'llm', 'web.hub.providers_pricing']] },
  { label: 'web.hub.core_runtime', links: [['settings', 'i18n', 'web.hub.runtime_language'], ['settings', 'memory', 'web.hub.memory_system'], ['settings', 'agent', 'web.hub.agent_loop'], ['settings', 'web_search', 'web.hub.web_search']] },
  { label: 'web.hub.connections', links: [['settings', 'channel_access', 'web.hub.channels'], ['settings', 'wecom', 'web.hub.wecom'], ['settings', 'weixin', 'web.hub.weixin'], ['settings', 'telegram', 'web.hub.telegram'], ['settings', 'api', 'web.hub.api'], ['relay', null, 'web.hub.remote_access']] },
  { label: 'web.hub.security_diagnostics', links: [['audit', null, 'web.hub.diagnostics'], ['settings', 'admin', 'web.hub.access_tokens'], ['runtime', 'maintenance', 'web.hub.maintenance']] },
] as const;

function settingsHref(section: Section, group?: string, hostOnly = false) {
  const url = new URL(sectionHref(section), window.location.href);
  if (group) url.searchParams.set(section === 'runtime' ? 'runtime_tab' : 'group', group);
  if (hostOnly || section !== 'models') { url.searchParams.delete('subject'); url.searchParams.delete('sprite'); }
  if (section === 'settings' && group === 'llm') url.hash = 'model-pricing';
  return `${url.pathname}${url.search}${url.hash}`;
}

function followLink(event: MouseEvent<HTMLAnchorElement>, navigate: (href: string) => void) {
  if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  navigate(event.currentTarget.href);
}

function hubLabel(section: Section) {
  const keys: Partial<Record<Section, string>> = {
    overview: 'web.hub.overview', usage: 'web.hub.analytics', runtime: 'web.hub.runtime',
    memory: 'web.hub.memory', sprites: 'web.hub.sprites', attention: 'web.hub.network',
    identity: 'web.hub.identity', people: 'web.hub.contacts', content: 'web.hub.capabilities',
    models: 'web.hub.model_orchestration', settings: 'web.hub.settings', relay: 'web.hub.connections', audit: 'web.hub.security_diagnostics',
  };
  const key = keys[section];
  return key ? tr(key) : t(NAV.find(item => item.id === section)?.label || section);
}

export function AdminShell({ name, language, lifeState, section, href, platformUrl, onNavigate, onNavigateHref, onSectionLinkClick, onLogout, children, titleContent }: AdminShellProps) {
  const [settingsQuery, setSettingsQuery] = useState('');
  const [paletteOpen, setPaletteOpen] = useState(false);
  useEffect(() => {
    const shortcut = (event: KeyboardEvent) => {
      if (event.isComposing || event.defaultPrevented || event.altKey || event.shiftKey || !(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== 'k') return;
      event.preventDefault();
      setPaletteOpen(true);
    };
    window.addEventListener('keydown', shortcut);
    return () => window.removeEventListener('keydown', shortcut);
  }, []);
  const params = new URL(href).searchParams;
  const maintenanceView = section === 'runtime' && params.get('runtime_tab') === 'maintenance';
  const settingsMode = section === 'models' || section === 'settings' || section === 'audit' || section === 'relay' || maintenanceView;
  const normalizedQuery = settingsQuery.trim().toLocaleLowerCase();
  const settingsGroups = SETTINGS_GROUPS.map(group => ({
    ...group,
    links: tr(group.label).toLocaleLowerCase().includes(normalizedQuery) ? group.links
      : group.links.filter(([, , label]) => tr(label).toLocaleLowerCase().includes(normalizedQuery)),
  })).filter(group => group.links.length > 0);
  const lifeLabel = lifeState === 'resting' ? tr('web.hub.idle') : t(lifeState === 'live' ? '生命信号在线' : lifeState === 'paused' ? '已暂停响应' : lifeState === 'degraded' ? '请求异常退避中' : '等待生命信号');
  const link = (id: Section, key: string) => {
    const ItemIcon = PRIMARY.find(([sectionId]) => sectionId === id)?.[2];
    const selected = section === id;
    return <a className={`workspace-section-link${selected ? ' active' : ''}`} href={sectionHref(id)} onClick={event => onSectionLinkClick(event, id)} aria-current={selected ? 'page' : undefined} key={id}>
      {ItemIcon ? <ItemIcon size={16} /> : null}<span>{tr(key)}</span>
    </a>;
  };
  const brand = name ? `${name} · ${tr('web.hub.title')}` : tr('web.hub.title');
  return <main className={`admin-shell life-${lifeState}${settingsMode ? ' settings-mode' : ''}`} data-language={language}>
    <aside className="admin-sidebar">
      {settingsMode ? <>
        <button className="admin-back-link" type="button" onClick={() => { setSettingsQuery(''); onNavigate('overview'); }}><ChevronLeft size={16} />{tr('web.hub.back')}</button>
        <SearchField aria-label={tr('web.hub.search_settings')} placeholder={tr('web.hub.search_settings')} value={settingsQuery} onChange={setSettingsQuery} />
        <nav className="workspace-nav settings-sidebar-nav" aria-label={tr('web.hub.settings')}>
          {settingsGroups.length === 0 && <p className="settings-sidebar-empty" role="status">{tr('web.hub.no_matches')}</p>}
          {settingsGroups.map(group => <section className="settings-sidebar-group" key={group.label}>
            <h2>{tr(group.label)}</h2>
            {group.links.map(([id, param, label]) => {
              const selected = section === id && (!param || (id === 'runtime' ? params.get('runtime_tab') === param : (params.get('group') || 'llm') === param));
              const href = settingsHref(id, param || undefined);
              return <a className={`workspace-section-link${selected ? ' active' : ''}`} href={href} aria-current={selected ? 'page' : undefined} key={`${id}-${param || 'default'}`} onClick={event => {
                followLink(event, onNavigateHref);
              }}><span>{tr(label)}</span></a>;
            })}
          </section>)}
        </nav>
      </> : <>
        <div className="admin-brand"><img src="/favicon.png" alt="" /><div><b title={brand}>{brand}</b><Button variant="ghost" size="sm" aria-label={tr('web.hub.commands')} aria-keyshortcuts="Meta+K Control+K" onClick={() => setPaletteOpen(true)}><kbd>⌘K</kbd></Button></div></div>
        <nav className="workspace-nav" aria-label={tr('web.hub.title')}>
          {PRIMARY.map(([id, key, Icon]) => <a className={`workspace-section-link${section === id ? ' active' : ''}`} href={sectionHref(id)} onClick={event => onSectionLinkClick(event, id)} aria-current={section === id ? 'page' : undefined} key={id}><Icon size={16} /><span>{tr(key)}</span></a>)}
          <details className="identity-nav-group" open={['identity', 'people', 'content'].includes(section)}>
            <summary><Fingerprint size={16} /><span>{tr('web.hub.identity_group')}</span><ChevronRight className="identity-chevron" size={14} /></summary>
            <div>{link('identity', 'web.hub.identity')}{link('content', 'web.hub.capabilities')}{link('people', 'web.hub.contacts')}</div>
          </details>
        </nav>
      </>}
      <div className="sidebar-foot">
        {!settingsMode && <a className="workspace-section-link settings-entry" href={settingsHref('models', undefined, true)} onClick={event => followLink(event, onNavigateHref)}><Settings2 size={16} /><span>{tr('web.hub.settings')}</span></a>}
        <span className="sidebar-presence"><i />{lifeLabel}</span>
        <button type="button" onClick={onLogout}><LogOut size={16} /><span>{tr('web.hub.exit')}</span></button>
      </div>
    </aside>
    <section className="admin-main">
      <header className="admin-topbar">
        <div className="topbar-title" data-has-workspace-picker={titleContent ? true : undefined}><h1>{maintenanceView ? tr('web.hub.maintenance') : hubLabel(section)}</h1>{titleContent}</div>
        <div className="topbar-actions">
          {settingsMode && <button className="mobile-hub-back" type="button" onClick={() => onNavigate('overview')}><ChevronLeft size={15} /><span>{tr('web.hub.back')}</span></button>}
          <AdminLanguageSwitch />
          {!settingsMode && <a className="mobile-settings-link" href={settingsHref('models', undefined, true)} onClick={event => followLink(event, onNavigateHref)} aria-label={tr('web.hub.settings')}><Settings2 size={16} /></a>}
          {platformUrl && <a href={platformUrl} target="_blank" rel="noreferrer">{tr('web.hub.collaboration')}</a>}
          <a href="/">{tr('web.hub.life_home')}</a>
          <Button className="mobile-hub-logout" variant="ghost" size="sm" aria-label={tr('web.hub.exit')} title={tr('web.hub.exit')} onClick={onLogout}><LogOut size={16} /></Button>
        </div>
      </header>
      <div className="admin-content">{children}</div>
    </section>
    {paletteOpen && <CommandPalette title={tr('web.hub.commands')} searchLabel={tr('web.hub.search_commands')} emptyLabel={tr('web.hub.no_matches')} closeLabel={t('关闭')} onDismiss={() => setPaletteOpen(false)} commands={[
      ...[...PRIMARY.map(([id]) => id), 'identity', 'people', 'content'].map(id => ({ id, label: hubLabel(id as Section), run: () => { setPaletteOpen(false); onNavigate(id as Section); } })),
      ...SETTINGS_GROUPS.flatMap(group => group.links.map(([id, param, label]) => ({ id: `${id}-${param ?? ''}`, label: tr(label), hint: tr(group.label), run: () => { setPaletteOpen(false); onNavigateHref(settingsHref(id, param ?? undefined)); } }))),
    ]} />}
  </main>;
}
