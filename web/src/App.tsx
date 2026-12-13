import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { ExternalLink, KeyRound, RotateCcw, RotateCw } from 'lucide-react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { useCompositionGuard } from '@coworker/ui/keyboard-composition';
import { Button, Input, Modal } from '@coworker/ui/primitives';
import { ChatDock } from './components/ChatDock';
import { RuntimeLedger, type RuntimeLogFeed } from './components/RuntimeLedger';
import { useCommunicationToken } from './hooks/useCommunicationToken';
import {
  COMMUNICATION_CREDENTIAL_USERNAME,
  COMMUNICATION_PASSWORD_AUTOCOMPLETE,
  COMMUNICATION_USERNAME_AUTOCOMPLETE,
} from './lib/browserCredentials';
import { useRuntimeLogStream } from './hooks/useRuntimeLogStream';
import { useStatus } from './hooks/useStatus';
import { useProfile } from './hooks/useProfile';
import { activityStateFromEvents, type ActivityState } from './lib/runtimeFeed';
import { StatusCube } from './status/StatusCube';
import { formatCacheRate, formatCount, formatTokenUnits } from './lib/usageStats';
import { AppearanceSwitch, LanguageSwitch, t, tr, useAdminI18n } from './i18n/admin';
import type {
  FullStatus,
  ProfileInfo,
} from './api/types';
import './status/identity-card.css';
import './status/usage-summary.css';

const STATES: Record<ActivityState, { name: string; desc: string }> = {
  thinking: { name: '思考中', desc: '正在把线索揉进记忆，等待下一步判断。' },
  idle: { name: '待命中', desc: '暂时没有进行中的思考或工具调用，等待下一次信号。' },
  sleeping: { name: '休息中', desc: '进入低频待机，只保留心跳和轻量监听。' },
  communicating: { name: '沟通中', desc: '准备接收你的新问题，并把回复写得更清楚。' },
  exploring: { name: '探索中', desc: '正在并行展开假设，寻找更好的测试路径。' },
};
const PROFILE_MARKDOWN_ELEMENTS = ['p', 'strong', 'em', 'ul', 'ol', 'li', 'a', 'code', 'br'];

function App() {
  useAdminI18n();
  const [page, setPage] = useState<'identity' | 'details'>('identity');
  const { token: communicationToken, setToken: setCommunicationToken } = useCommunicationToken();
  // 运行日志：实时订阅后端 /api/logs/stream（InteractionLogger 的唯一 tap）。
  // 身份证正面：轮询 /api/status 回填身份与生命体征（age_days 等由后端按当前日期动态计算）。
  const { data, error } = useStatus(communicationToken);
  const { data: profile } = useProfile(
    communicationToken,
    data.communication_token_configured === true,
  );
  const runtimeLogs = useRuntimeLogStream(
    communicationToken,
    data.communication_token_configured === true,
  );
  const { state: activity } = useMemo(
    () => activityStateFromEvents(runtimeLogs.events),
    [runtimeLogs.events],
  );
  const effectiveState = STATES[activity];

  const status = data;
  const flipped = page === 'details';
  const name = profile.name || status.identity?.name || t('未命名');
  const activityLabel = error ? tr('web.hub.status_unavailable') : activity === 'idle' ? tr('web.hub.idle') : t(effectiveState.name);

  return (
    <>
      <main className="shell">
        <header className="status-topbar">
          <div className="status-topbar-actions">
            <AppearanceSwitch />
            <LanguageSwitch className="status-language-toggle" />
            {status.communication_token_configured === true && <StatusTokenControl token={communicationToken} onChange={setCommunicationToken} />}
            {status.platform?.web_ui_available && status.platform.url && <a className="status-portal-link" href={status.platform.url} target="_blank" rel="noreferrer">{tr('web.hub.collaboration')}</a>}
            <a className="status-portal-link status-hub-link" href="/admin" aria-label={tr('web.hub.title')}>{tr('web.hub.title')} <ExternalLink size={12} aria-hidden="true" /></a>
          </div>
        </header>
        <div className={`id-flip${flipped ? ' flipped' : ''}`}>
          <header className="id-band">
            <img className="status-brand-mark" src="/favicon.png" alt="" />
            <h1 className="name">{name}</h1>
            <span className="status-tag status-activity" data-activity={error ? 'error' : activity}>{activityLabel}</span>
            <div className="id-band-actions">
              {status.vitals?.cycle_count != null && <span className="status-cycle">{t('生命循环')} · {t('第 {{count}} 次', { count: status.vitals.cycle_count })}</span>}
              <Button
                size="sm"
                variant="ghost"
                className="status-flip-button"
                onClick={() => setPage(current => current === 'identity' ? 'details' : 'identity')}
              >
                {flipped ? <RotateCcw size={13} aria-hidden="true" /> : <RotateCw size={13} aria-hidden="true" />}
                <span>{flipped ? tr('web.hub.status_flip_profile') : tr('web.hub.status_flip_live')}</span>
              </Button>
            </div>
          </header>
          <div className="id-flip-inner">
            <div className="id-face id-face-front" inert={flipped}>
              <IdentityPage
                data={status}
                profile={profile}
                error={error}
                activity={activity}
                activityLabel={activityLabel}
                visible={!flipped}
              />
            </div>
            <div className="id-face id-face-back" inert={!flipped}>
              <BackFace data={status} runtimeLogs={runtimeLogs} visible={flipped} />
            </div>
          </div>
        </div>
      </main>
      <ChatDock counterpartName={profile.name || status.identity?.name || t('搭档')} />
    </>
  );
}

function StatusTokenControl({
  token,
  onChange,
}: {
  token: string;
  onChange: (token: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState('');
  const dialogId = useId();
  const inputId = useId();
  const noteId = useId();
  const passwordInput = useRef<HTMLInputElement>(null);
  const { guards } = useCompositionGuard(passwordInput);

  const close = () => {
    setOpen(false);
    setDraft('');
  };
  const save = (value: string) => {
    onChange(value);
    close();
  };

  return (
    <>
      <Button
        size="sm"
        variant="ghost"
        className="status-token-trigger"
        onClick={() => {
          setDraft(token);
          setOpen(true);
        }}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? dialogId : undefined}
        aria-label={t('设置通信令牌')}
      >
        <KeyRound size={13} aria-hidden="true" />
        <span>{token ? t('令牌已设置') : t('设置令牌')}</span>
      </Button>
      {open && (
        <Modal
          id={dialogId}
          aria-label={t('设置通信令牌')}
          initialFocus={passwordInput}
          onDismiss={close}
          dismissOnBackdrop
        >
          <form
            className="status-token-form"
            onSubmit={event => {
              event.preventDefault();
              save(draft);
            }}
            onKeyDown={event => {
              if (event.key === 'Enter' && guards(event.nativeEvent)) event.preventDefault();
            }}
          >
            <label htmlFor={inputId}>{t('通信令牌')}</label>
            <input
              className="credential-username"
              type="text"
              name="username"
              value={COMMUNICATION_CREDENTIAL_USERNAME}
              autoComplete={COMMUNICATION_USERNAME_AUTOCOMPLETE}
              readOnly
              tabIndex={-1}
              aria-hidden="true"
            />
            <Input
              ref={passwordInput}
              id={inputId}
              type="password"
              name="password"
              value={draft}
              onChange={event => setDraft(event.target.value)}
              placeholder={t('API__COMMUNICATION_TOKEN 或管理员令牌')}
              autoComplete={COMMUNICATION_PASSWORD_AUTOCOMPLETE}
              aria-describedby={noteId}
              maxLength={4096}
            />
            <p id={noteId} className="status-token-note">{t('通信令牌保存在此浏览器，关闭页面后仍然有效；清空并保存后才会移除。')}</p>
            <div className="status-token-actions">
              <Button size="sm" variant="ghost" onClick={close}>{t('取消')}</Button>
              <Button size="sm" onClick={() => save('')}>{t('清除')}</Button>
              <Button type="submit" size="sm" variant="primary">{t('保存')}</Button>
            </div>
          </form>
        </Modal>
      )}
    </>
  );
}

function IdentityPage({
  data,
  profile,
  error,
  activity,
  activityLabel,
  visible,
}: {
  data: FullStatus;
  profile: ProfileInfo;
  error: string | null;
  activity: ActivityState;
  activityLabel: string;
  visible: boolean;
}) {
  const currentState = STATES[activity];
  const identity = data.identity || {};
  // 后端未回填身份时显示「未知」，不再伪造默认值。
  const name = profile.name || identity.name || t('未命名');
  const birth = profile.earliest_log_ts ? profile.earliest_log_ts.slice(0, 10) : (identity.birth || null);
  const ageDays = birth ? Math.floor((Date.now() - new Date(birth).getTime()) / 86_400_000) : null;
  const ageText = ageDays != null ? t('{{days}} 天', { days: ageDays }) : t('未知');
  const readme = profile.readme;
  const readmeRef = useRef<HTMLDivElement | null>(null);

  useSmoothWheelScroll(readmeRef);

  return (
    <article
      className="id-card"
      aria-label={t('{{name}} 的身份档案', { name })}
    >
      <div className="id-body">
        <div className="id-left">
          <div className="cube-caption"><span>{t('三阶魔方')}</span><span>CSS 3D / ASCII</span></div>
          <StatusCube visible={visible} label={t('三阶魔方')} />
        </div>

        <div className="id-right">
          <div className="state-visual" aria-live="polite">
            <div className="state-copy">
              <span className="state-kicker">{t('当前状态')}</span>
              <strong>{activityLabel}</strong>
              <span>{error ? t('状态接口异常：{{error}}', { error }) : t(currentState.desc)}</span>
              {data.communication_token_configured === true && data.authenticated === false && (
                <span className="status-auth-note">
                  {t('管理员已设置通信令牌。输入令牌后即可查看完整状态与用量。')}
                </span>
              )}
            </div>
          </div>

          <dl className="meta-grid">
            <div><dt>{t('出生')}</dt><dd>{birth ?? t('未知')}</dd></div>
            <div><dt>{t('年龄')}</dt><dd>{ageText}</dd></div>
            <div><dt>{t('现居地')}</dt><dd>{profile.current_location ?? t('未知')}</dd></div>
          </dl>

          <div className="bio-block">
            <span className="bio-label">{t('自述')}</span>
            <div ref={readmeRef} className="bio-readme">
              {readme ? <ProfileMarkdown text={readme} /> : <p>{t('未知')}</p>}
            </div>
          </div>
        </div>
      </div>

    </article>
  );
}

function ProfileMarkdown({ text }: { text: string }) {
  const contentLanguage = /[\u3400-\u9fff]/.test(text) ? 'zh-CN' : 'en';
  return (
    <div className="profile-markdown" lang={contentLanguage}>
      <ReactMarkdown
        allowedElements={PROFILE_MARKDOWN_ELEMENTS}
        remarkPlugins={[remarkGfm]}
        components={{
          a: ({ href, children }) => (
            <a href={href} target="_blank" rel="noreferrer">
              {children}
            </a>
          ),
        }}
      >
        {text}
      </ReactMarkdown>
    </div>
  );
}

function useSmoothWheelScroll<T extends HTMLElement>(ref: React.RefObject<T | null>) {
  useEffect(() => {
    const el = ref.current;
    if (!el) return;

    let target = el.scrollTop;
    let raf = 0;

    const tick = () => {
      const current = el.scrollTop;
      const diff = target - current;
      if (Math.abs(diff) < 0.5) {
        el.scrollTop = target;
        raf = 0;
        return;
      }
      el.scrollTop = current + diff * 0.18;
      raf = requestAnimationFrame(tick);
    };

    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey) return;
      const max = el.scrollHeight - el.clientHeight;
      if (max <= 0) return;

      if (!raf) target = el.scrollTop;

      let delta = e.deltaY;
      if (e.deltaMode === 1) delta *= 16;
      else if (e.deltaMode === 2) delta *= el.clientHeight;

      const next = Math.max(0, Math.min(max, target + delta));
      if (next === target) return;

      e.preventDefault();
      target = next;
      if (!raf) raf = requestAnimationFrame(tick);
    };

    el.addEventListener('wheel', onWheel, { passive: false });
    return () => {
      el.removeEventListener('wheel', onWheel);
      if (raf) cancelAnimationFrame(raf);
    };
  }, [ref]);
}

function BackFace({
  data,
  runtimeLogs,
  visible,
}: {
  data: FullStatus;
  runtimeLogs: RuntimeLogFeed;
  visible: boolean;
}) {
  return (
    <article className="detail-card back-card" aria-label={t('{{name}} 的运行日志（实时事件流）', { name: data.identity?.name || t('搭档') })}>
      <UsageStatsPanel data={data} />
      <section className="status-ledger">
        <header><h2>{tr('web.hub.status_live_log')}</h2><a href="/admin?section=runtime&runtime_tab=logs">{tr('web.hub.front_life_log')}</a></header>
        <RuntimeLedger runtimeLogs={runtimeLogs} visible={visible} />
      </section>
    </article>
  );
}

function UsageStatsPanel({ data }: { data: FullStatus }) {
  const stats = data.usage_stats;
  if (!stats || (!stats.today && !stats.last_7_days)) return <section className="usage-panel status-usage-unavailable" aria-label={t('令牌和调用统计')}>
    <span>{tr('web.hub.status_no_usage')}</span>
    <a href="/admin?section=usage">{tr('web.hub.front_analysis')}</a>
  </section>;

  const today = stats.today;
  const week = stats.last_7_days;
  return (
    <section className="usage-panel" aria-label={t('令牌和调用统计')}>
      <div className="usage-bar">
        <div className="usage-bar-summary">
          <span>{tr('web.hub.status_today_tokens')}<b>{formatTokenUnits(today?.total_tokens)}</b></span>
          <span>{tr('web.hub.status_week_tokens')}<b>{formatTokenUnits(week?.total_tokens)}</b></span>
          <span>{tr('web.hub.status_cache_rate')}<b>{formatCacheRate(week?.cache_rate ?? today?.cache_rate)}</b></span>
          <span className="status-usage-model" title={data.vitals?.model || undefined}>{t('主线模型')}<b>{data.vitals?.model || '—'}</b></span>
        </div>
        <a className="status-analysis-link" href="/admin?section=usage">{tr('web.hub.front_analysis')}</a>
      </div>
    </section>
  );
}

export default App;
