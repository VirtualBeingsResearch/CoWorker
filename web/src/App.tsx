import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  Bot,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Database,
  ExternalLink,
  KeyRound,
  Settings2,
  Timer,
  Wrench,
  type LucideIcon,
} from 'lucide-react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { useCompositionGuard } from '@coworker/ui/keyboard-composition';
import { Button, IconButton, Input, Modal, SegmentedControl } from '@coworker/ui/primitives';
import { DataList, MetricCard, StatGrid } from '@coworker/ui/patterns';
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
import {
  USAGE_SCOPE_LABELS,
  USAGE_WINDOWS,
  clampPercent,
  formatCacheRate,
  formatCount,
  formatTokenUnits,
  totalFromModelStats,
  usageModelLabel,
  usageScopeClassName,
  usageScopeEntries,
  type UsageWindowKey,
} from './lib/usageStats';
import { AppearanceSwitch, LanguageSwitch, t, tr, useAdminI18n } from './i18n/admin';
import type {
  FullStatus,
  ProfileInfo,
  UsageModelStats,
  UsageProviderModelStats,
  UsageWindowStats,
} from './api/types';
import './status/identity-card.css';
import './status/usage-summary.css';

const STATES: Record<ActivityState, { name: string; color: string; desc: string }> = {
  thinking: { name: '思考中', color: 'var(--coral)', desc: '正在把线索揉进记忆，等待下一步判断。' },
  idle: { name: '待命中', color: 'var(--amber)', desc: '暂时没有进行中的思考或工具调用，等待下一次信号。' },
  sleeping: { name: '休息中', color: 'var(--sky)', desc: '进入低频待机，只保留心跳和轻量监听。' },
  communicating: { name: '沟通中', color: 'var(--lime)', desc: '准备接收你的新问题，并把回复写得更清楚。' },
  exploring: { name: '探索中', color: 'var(--lavender)', desc: '正在并行展开假设，寻找更好的测试路径。' },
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
  const frontFlip = useRef<HTMLButtonElement>(null);
  const backFlip = useRef<HTMLButtonElement>(null);
  const focusAfterFlip = useRef(false);
  const flip = () => {
    focusAfterFlip.current = true;
    setPage(current => current === 'identity' ? 'details' : 'identity');
  };
  useLayoutEffect(() => {
    if (!focusAfterFlip.current) return;
    focusAfterFlip.current = false;
    (flipped ? backFlip : frontFlip).current?.focus({ preventScroll: true });
  }, [flipped]);

  return (
    <>
      <main
        className="shell shell-centered"
        data-mood={effectiveState.name}
        style={{ '--active-color': effectiveState.color } as React.CSSProperties}
      >
        <header className="status-topbar">
          <img className="status-brand-mark" src="/favicon.png" alt="" />
          <div className="status-topbar-actions">
            <AppearanceSwitch />
            <LanguageSwitch className="status-language-toggle" />
            {status.communication_token_configured === true && <StatusTokenControl token={communicationToken} onChange={setCommunicationToken} />}
            {status.platform?.web_ui_available && status.platform.url && <a className="status-portal-link" href={status.platform.url} target="_blank" rel="noreferrer">{tr('web.hub.collaboration')}</a>}
            <a className="status-portal-link status-hub-link" href="/admin" aria-label={tr('web.hub.title')}>{tr('web.hub.title')} <ExternalLink size={12} aria-hidden="true" /></a>
          </div>
        </header>
        <div className={`id-flip ${flipped ? 'flipped' : ''}`} aria-live="polite">
          <div className="id-flip-inner">
            <div className="id-face id-face-front" inert={flipped}>
              <IdentityPage
                data={status}
                profile={profile}
                error={error}
                activity={activity}
                visible={!flipped}
                onFlip={flip}
                flipRef={frontFlip}
              />
            </div>
            <div className="id-face id-face-back" inert={!flipped}>
              <BackFace data={status} runtimeLogs={runtimeLogs} onFlip={flip} flipRef={backFlip} visible={flipped} />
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
  visible,
  onFlip,
  flipRef,
}: {
  data: FullStatus;
  profile: ProfileInfo;
  error: string | null;
  activity: ActivityState;
  visible: boolean;
  onFlip: () => void;
  flipRef: React.Ref<HTMLButtonElement>;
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
      data-mood={currentState.name}
      style={{ '--active-color': currentState.color } as React.CSSProperties}
      aria-label={t('{{name}} 的身份档案', { name })}
    >
      <header className="id-band">
        <div className="id-band-main">
          <h1 className="name">{name}</h1>
        </div>
        <div className="id-band-tools">
          <p className="kicker">{t('虚拟生命体')}</p>
        </div>
      </header>

      <div className="id-body">
        <div className="id-left">
          <StatusCube visible={visible} label={t('三阶魔方')} />
        </div>

        <div className="id-right">
          <div className="state-visual" aria-live="polite">
            <div className="state-copy">
              <span className="state-kicker">{t('当前状态')}</span>
              <strong>{t(currentState.name)}</strong>
              <span>{error ? t('状态接口异常：{{error}}', { error }) : t(currentState.desc)}</span>
              {data.communication_token_configured === true && data.authenticated === false && (
                <span className="status-auth-note">
                  {t('管理员已设置通信令牌。输入令牌后即可查看完整状态与用量。')}
                </span>
              )}
            </div>
            <div className="state-wave" aria-hidden="true">
              <i style={{ '--h': '42%', '--n': 1 } as React.CSSProperties} />
              <i style={{ '--h': '72%', '--n': 2 } as React.CSSProperties} />
              <i style={{ '--h': '54%', '--n': 3 } as React.CSSProperties} />
              <i style={{ '--h': '86%', '--n': 4 } as React.CSSProperties} />
              <i style={{ '--h': '38%', '--n': 5 } as React.CSSProperties} />
              <i style={{ '--h': '64%', '--n': 6 } as React.CSSProperties} />
            </div>
          </div>

          <div className="meta-grid">
            <div className="capsule"><span>{t('出生')}</span><strong>{birth ?? t('未知')}</strong></div>
            <div className="capsule"><span>{t('年龄')}</span><strong>{ageText}</strong></div>
            <div className="capsule capsule-full"><span>{t('现居地')}</span><strong>{profile.current_location ?? t('未知')}</strong></div>
          </div>

          <div className="bio-block">
            <span className="bio-label">{t('自述')}</span>
            <div ref={readmeRef} className="bio-readme">
              {readme ? <ProfileMarkdown text={readme} /> : <p>{t('未知')}</p>}
            </div>
          </div>
        </div>
      </div>

      <IconButton ref={flipRef} className="card-flip-arrow" onClick={onFlip} aria-label={t('切换到运行日志')}>
        <ChevronRight size={14} strokeWidth={2} />
      </IconButton>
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
  onFlip,
  flipRef,
  visible,
}: {
  data: FullStatus;
  runtimeLogs: RuntimeLogFeed;
  onFlip: () => void;
  flipRef: React.Ref<HTMLButtonElement>;
  visible: boolean;
}) {
  return (
    <article className="detail-card back-card" aria-label={t('{{name}} 的运行日志（实时事件流）', { name: data.identity?.name || t('搭档') })}>
      <div className="back-card-links">
        <a href="/admin?section=usage">{tr('web.hub.front_analysis')}</a>
        <a href="/admin?section=runtime&runtime_tab=logs">{tr('web.hub.front_life_log')}</a>
      </div>
      <UsageStatsPanel data={data} />
      <RuntimeLedger runtimeLogs={runtimeLogs} visible={visible} />
      <IconButton ref={flipRef} className="card-flip-arrow" onClick={onFlip} aria-label={t('返回身份档案')}>
        <ChevronLeft size={14} strokeWidth={2} />
      </IconButton>
    </article>
  );
}

function formatDurationSeconds(value?: number | null): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  if (value < 0) return '—';
  const rounded = Math.round(value);
  if (rounded >= 60) {
    const minutes = Math.floor(rounded / 60);
    const seconds = rounded % 60;
    return t('{{minutes}}分 {{seconds}}秒', { minutes, seconds: String(seconds).padStart(2, '0') });
  }
  if (value < 10 && Math.abs(value - rounded) >= 0.05) return t('{{seconds}}秒', { seconds: value.toFixed(1) });
  return t('{{seconds}}秒', { seconds: rounded });
}

function UsageMetric({
  label,
  value,
  detail,
  title,
  compact = false,
  icon: Icon,
}: {
  label: string;
  value: string;
  detail?: string;
  title?: string;
  compact?: boolean;
  icon: LucideIcon;
}) {
  return (
    <MetricCard
      className={`usage-metric${compact ? ' usage-metric-compact' : ''}`}
      title={title}
      label={label}
      value={value}
      note={detail}
      icon={<Icon size={15} strokeWidth={2} aria-hidden="true" />}
    />
  );
}

type UsageTopRow = {
  id: string;
  name: string;
  value: string;
  meta: string;
  width: string;
};

function UsageTopList({
  title,
  note,
  empty,
  rows,
}: {
  title: string;
  note: string;
  empty: string;
  rows: UsageTopRow[];
}) {
  return (
    <div className="usage-top-list">
      <div className="usage-subhead">
        <span>{title}</span>
        <strong>{rows.length ? note : '—'}</strong>
      </div>
      {rows.length ? (
        <DataList className="usage-top-rows" aria-label={title} items={rows} itemKey={row => row.id} renderItem={row => (
          <div className="usage-top-row">
            <div className="usage-top-main">
              <span title={row.name}>{row.name}</span>
              <strong>{row.value}</strong>
            </div>
            <div className="usage-top-track">
              <i style={{ '--w': row.width } as React.CSSProperties} />
            </div>
            <em>{row.meta}</em>
          </div>
        )} />
      ) : <div className="usage-top-rows"><p>{empty}</p></div>}
    </div>
  );
}

function UsageScopeCard({ stats }: { stats: UsageWindowStats }) {
  const entries = usageScopeEntries(stats);
  const totalTokens = entries.reduce(
    (sum, [, item]) => sum + (Number(item.total_tokens ?? 0) || 0),
    0,
  );
  const positiveEntries = entries.filter(([, item]) => (Number(item.total_tokens ?? 0) || 0) > 0);

  return (
    <div className="usage-scope-card" aria-label={t('来源拆分')}>
      <div className="usage-scope-head">
        <span>{t('来源拆分')}</span>
        <strong>{formatTokenUnits(totalTokens)} {t('令牌')}</strong>
      </div>
      <div className="usage-scope-track" aria-hidden="true">
        {positiveEntries.length ? positiveEntries.map(([name, item]) => {
          const tokens = Number(item.total_tokens ?? 0) || 0;
          return (
            <i
              key={name}
              className={usageScopeClassName(name)}
              style={{
                '--w': clampPercent((tokens / Math.max(1, totalTokens)) * 100),
              } as React.CSSProperties}
            />
          );
        }) : (
          <i className="scope-empty" style={{ '--w': '100%' } as React.CSSProperties} />
        )}
      </div>
      <div className="usage-scope-chips">
        {entries.map(([name, item]) => (
          <span
            key={name}
            title={t('{{llm}} LLM / {{tools}} 工具', { llm: formatCount(item.llm_calls), tools: formatCount(item.tool_calls) })}
          >
            <i className={usageScopeClassName(name)} aria-hidden="true" />
            <b>{t(USAGE_SCOPE_LABELS[name] || name)}</b>
            <em>{formatTokenUnits(item.total_tokens)}</em>
          </span>
        ))}
      </div>
    </div>
  );
}

function UsageStatsPanel({ data }: { data: FullStatus }) {
  const [windowKey, setWindowKey] = useState<UsageWindowKey>('today');
  const [expanded, setExpanded] = useState(false);
  const detailId = useId();
  const stats = data.usage_stats;
  const windowStats = stats?.[windowKey];
  if (!stats || !windowStats) return null;

  const tokenTitle = [
    t('输入：{{count}}', { count: formatCount(windowStats.input_tokens) }),
    t('输出：{{count}}', { count: formatCount(windowStats.output_tokens) }),
    t('缓存：{{count}}', { count: formatCount(windowStats.cached_tokens) }),
  ].join('\n');

  const modelBuckets: Record<string, UsageModelStats | UsageProviderModelStats> =
    windowStats.by_provider_model || windowStats.by_model || {};
  const modelEntries = Object.entries(modelBuckets)
    .sort(([, a], [, b]) => totalFromModelStats(b) - totalFromModelStats(a))
    .slice(0, 3);
  const maxModelTokens = Math.max(1, ...modelEntries.map(([, item]) => totalFromModelStats(item)));
  const modelRows = modelEntries.map(([name, item]) => ({
    id: name,
    name: usageModelLabel(name, item),
    value: formatTokenUnits(item.total_tokens),
    meta: t('{{calls}} 次调用 · 缓存 {{rate}}', { calls: formatCount(item.llm_calls), rate: formatCacheRate(item.cache_rate) }),
    width: clampPercent((totalFromModelStats(item) / maxModelTokens) * 100),
  }));

  const toolEntries = Object.entries(windowStats.tools || {})
    .sort(([, a], [, b]) => Number(b || 0) - Number(a || 0))
    .slice(0, 3);
  const maxToolCalls = Math.max(1, ...toolEntries.map(([, count]) => Number(count || 0)));
  const toolRows = toolEntries.map(([name, count]) => ({
    id: name,
    name,
    value: formatCount(count),
    meta: t('{{calls}} 次工具调用', { calls: formatCount(count) }),
    width: clampPercent((Number(count || 0) / maxToolCalls) * 100),
  }));
  const activeWindowLabel = USAGE_WINDOWS.find(item => item.key === windowKey)?.label ?? '今日';

  return (
    <section
      className={`usage-panel ${expanded ? 'usage-expanded' : 'usage-collapsed'}`}
      aria-label={t('令牌和调用统计')}
    >
      <div className="usage-bar">
        <div className="usage-bar-summary" aria-label={t('{{window}}用量摘要', { window: t(activeWindowLabel) })}>
          <span><b>{formatTokenUnits(windowStats.total_tokens)}</b> {t('令牌')}</span>
          <span><b>{formatCacheRate(windowStats.cache_rate)}</b> {t('缓存')}</span>
          <span><b>{formatCount(windowStats.llm_calls)}</b> {t('大模型')}</span>
          <span><b>{formatCount(windowStats.tool_calls)}</b> {t('工具')}</span>
          <span><b>{formatDurationSeconds(windowStats.avg_thinking_seconds)}</b> {t('思考')}</span>
        </div>
        <Button
          size="sm"
          variant="ghost"
          className="usage-expand-btn"
          onClick={() => setExpanded(value => !value)}
          aria-expanded={expanded}
          aria-controls={expanded ? detailId : undefined}
          aria-label={expanded ? t('收起统计') : t('展开统计')}
          title={expanded ? t('收起统计') : t('展开统计')}
        >
          <span>{expanded ? t('收起') : t('详情')}</span>
          {expanded ? <ChevronUp size={12} strokeWidth={2} /> : <ChevronDown size={12} strokeWidth={2} />}
        </Button>
      </div>
      {expanded && (
        <div id={detailId} className="usage-expanded-region">
          <div className="usage-panel-head">
            <div>
              <strong>{t('令牌、缓存与调用')}</strong>
            </div>
            <SegmentedControl
              className="usage-tabs"
              label={t('统计窗口')}
              value={windowKey}
              onChange={setWindowKey}
              options={USAGE_WINDOWS.map(item => ({ value: item.key, label: t(item.label) }))}
            />
          </div>
          <StatGrid className="usage-grid">
            <UsageMetric
              label={t('总令牌')}
              value={formatTokenUnits(windowStats.total_tokens)}
              detail={t('输入 {{input}} / 输出 {{output}}', { input: formatTokenUnits(windowStats.input_tokens), output: formatTokenUnits(windowStats.output_tokens) })}
              title={tokenTitle}
              icon={Database}
            />
            <UsageMetric
              label={t('缓存命中')}
              value={formatCacheRate(windowStats.cache_rate)}
              detail={t('已缓存 {{cached}}', { cached: formatTokenUnits(windowStats.cached_tokens) })}
              icon={Activity}
            />
            <UsageMetric
              label={t('大模型请求')}
              value={formatCount(windowStats.llm_calls)}
              detail={t('模型响应次数')}
              icon={Bot}
            />
            <UsageMetric
              label={t('工具调用')}
              value={formatCount(windowStats.tool_calls)}
              detail={t('工具执行次数')}
              icon={Wrench}
            />
            <UsageMetric
              label={t('平均思考')}
              value={windowStats.avg_reasoning_tokens_per_call != null
                ? t('{{duration}}/{{tokens}} Token', {
                  duration: formatDurationSeconds(windowStats.avg_thinking_seconds),
                  tokens: formatTokenUnits(windowStats.avg_reasoning_tokens_per_call),
                })
                : formatDurationSeconds(windowStats.avg_thinking_seconds)}
              detail={windowStats.avg_reasoning_tokens_per_call != null
                ? t('{{count}} 轮推理 · 占输出 {{share}}', {
                  count: formatCount(windowStats.thinking_calls),
                  share: formatCacheRate(windowStats.reasoning_output_share),
                })
                : t('{{count}} 轮推理', { count: formatCount(windowStats.thinking_calls) })}
              title={windowStats.reasoning_tracking_coverage != null
                && windowStats.reasoning_tracking_coverage < 1
                ? t('思考数据覆盖 {{covered}}/{{total}} 次调用', {
                  covered: formatCount(windowStats.reasoning_tracked_calls),
                  total: formatCount(windowStats.tracked_calls),
                })
                : undefined}
              compact
              icon={Timer}
            />
          </StatGrid>
          <div className="usage-detail-grid">
            <UsageTopList title={t('模型分布')} note={t('按令牌')} empty={t('暂无模型调用')} rows={modelRows} />
            <UsageScopeCard stats={windowStats} />
            <UsageTopList title={t('工具排行')} note={t('按次数')} empty={t('暂无工具调用')} rows={toolRows} />
          </div>
        </div>
      )}
    </section>
  );
}

export default App;
