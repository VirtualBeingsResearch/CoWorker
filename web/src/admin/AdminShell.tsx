import type { MouseEvent, ReactNode } from 'react';
import { ChevronRight, LogOut, Orbit } from 'lucide-react';
import { Select } from '@coworker/ui/primitives';
import { AdminLanguageSwitch, t } from '../i18n/admin';
import { NAV, WORKSPACES, sectionHref, workspaceForSection, type Section, type Workspace } from './adminNavigation';

export type LifeState = 'live' | 'resting' | 'paused' | 'degraded' | 'quiet';

type AdminShellProps = {
  name: string;
  language: string;
  lifeState: LifeState;
  section: Section;
  lastSectionByWorkspace: Readonly<Record<Workspace, Section>>;
  onNavigate: (next: Section) => void;
  onSectionLinkClick: (event: MouseEvent<HTMLAnchorElement>, next: Section) => void;
  onLogout: () => void;
  children: ReactNode;
};

export function AdminShell({ name, language, lifeState, section, lastSectionByWorkspace, onNavigate, onSectionLinkClick, onLogout, children }: AdminShellProps) {
  const current = NAV.find(item => item.id === section) || NAV[0];
  const currentWorkspace = workspaceForSection(section);
  const workspaceOptions = WORKSPACES.map(workspace => ({
    label: t(workspace.label),
    options: workspace.sections.map(sectionId => ({
      value: sectionId,
      label: t(NAV.find(item => item.id === sectionId)?.label || sectionId),
    })),
  }));
  const lifeLabel = t(lifeState === 'live' ? '生命信号在线' : lifeState === 'resting' ? '安静休息中' : lifeState === 'paused' ? '已暂停响应' : lifeState === 'degraded' ? '请求异常退避中' : '等待生命信号');
  return <main className={`admin-shell life-${lifeState}`} data-language={language}>
    <aside className="admin-sidebar">
      <a className="admin-brand" href="/">
        <div className="brand-mark"><Orbit size={22} /><i /></div>
        <div><b>{name || 'Coworker'}</b><span>{t('生命值守台')}</span></div>
      </a>
      <nav className="workspace-nav" aria-label={t('照看室导航')}>
        {WORKSPACES.map(workspace => {
          const WorkspaceIcon = workspace.icon;
          const active = workspace.id === currentWorkspace.id;
          return <div className={`workspace-group${active ? ' active' : ''}`} role="group" aria-label={t(workspace.label)} key={workspace.id}>
            <div className="workspace-group-label" title={t(workspace.description)}>
              <WorkspaceIcon size={13} />
              <span>{t(workspace.label)}</span>
            </div>
            <div className="workspace-section-list">
              {workspace.sections.map(sectionId => {
                const item = NAV.find(candidate => candidate.id === sectionId)!;
                const ItemIcon = item.icon;
                const selected = section === item.id;
                return <a className={`workspace-section-link${selected ? ' active' : ''}`} href={sectionHref(item.id)} onClick={event => onSectionLinkClick(event, item.id)} aria-current={selected ? 'page' : undefined} title={t(item.description)} key={item.id}>
                  <ItemIcon size={15} />
                  <span>{t(item.label)}</span>
                </a>;
              })}
            </div>
          </div>;
        })}
      </nav>
      <nav className="mobile-workspace-nav" aria-label={t('照看室导航')}>
        {WORKSPACES.map(workspace => {
          const active = workspace.id === currentWorkspace.id;
          const target = active ? section : lastSectionByWorkspace[workspace.id];
          const WorkspaceIcon = workspace.icon;
          return <a className={`mobile-workspace-link${active ? ' active' : ''}`} href={sectionHref(target)} onClick={event => onSectionLinkClick(event, target)} title={t(workspace.description)} aria-label={t(workspace.label)} aria-current={active ? 'page' : undefined} key={workspace.id}>
            <WorkspaceIcon size={18} />
            <span>{t(workspace.mobileLabel)}</span>
          </a>;
        })}
      </nav>
      <div className="sidebar-foot">
        <span className="sidebar-presence"><i />{lifeLabel}</span>
        <button type="button" onClick={onLogout}><LogOut size={16} /><span>{t('退出本次值守')}</span></button>
      </div>
    </aside>
    <section className="admin-main">
      <header className="admin-topbar">
        <div className="topbar-title" data-has-workspace-picker>
          <p className="eyebrow">{t(currentWorkspace.label)}</p>
          <h1>{t(current.label)}</h1>
          <span>{t(current.description)}</span>
          <label className="workspace-picker">
            <span className="sr-only">{t('切换管理页面')}</span>
            <Select aria-label={t('切换管理页面')} value={section} onChange={next => onNavigate(next as Section)} options={workspaceOptions} />
          </label>
        </div>
        <div className="topbar-actions">
          <AdminLanguageSwitch />
          <div className="shell-life" aria-label={lifeLabel}><span><i />{lifeLabel}</span></div>
          <a href="/">{t('查看生命体主页')} <ChevronRight size={14} /></a>
        </div>
      </header>
      <div className="admin-content">
        {children}
      </div>
    </section>
  </main>;
}
