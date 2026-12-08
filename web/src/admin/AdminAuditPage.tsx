import { useState, useMemo, useEffect } from 'react';
import { Search, ShieldCheck, TriangleAlert, TerminalSquare, Fingerprint, MessagesSquare, Activity, RefreshCw } from 'lucide-react';
import { type SelectEntry, Select } from '@coworker/ui/primitives';
import type { Json } from './settings/types';
import { t } from '../i18n/admin';
import { Panel, Loading, Empty, useLoad, api } from './primitives';
import { formatDateTime, formatTime, formatDate, localDateKey } from '../lib/dateTime';

const TRAFFIC_DIRECTIONS: Record<string, string> = {
  inbound: '入站',
  outbound: '出站',
};

const TRAFFIC_STATUSES: Record<string, string> = {
  received: '已接收',
  sent: '已发送',
  denied: '已拒绝',
  failed: '失败',
  duplicate: '重复忽略',
};

const TRAFFIC_SOURCES: Record<string, string> = {
  access_policy: '访问策略',
  agent: 'Agent',
  desktop: 'Desktop',
  coworker_desktop: '桌面端',
  rest: 'REST',
  websocket: 'WebSocket',
  wecom: 'WeCom',
  weixin: '微信 Claw',
  telegram: 'Telegram',
  main: '主线',
  sprite: '精灵',
  bubble: '泡泡',
  internal: '内部协同',
};

const TRAFFIC_REASONS: Record<string, string> = {
  policy: '策略拒绝',
  rejection_notice: '拒绝通知',
  message_id: '消息 ID 重复',
  no_channel: '无匹配信道',
  participant_validation: '通信地址校验',
  delivery: '投递失败',
  empty: '空消息',
};

function trafficActorLabel(entry: Json): { role: string; kind: 'main' | 'sprite' | 'bubble' | 'none'; name: string; detail: string } {
  const actor = String(entry.actor || '').trim();
  const actorName = String(entry.actor_name || '').trim();
  const role = entry.direction === 'outbound' ? t('发') : t('收');
  if (!actor) return { role, kind: 'none', name: '—', detail: '' };
  if (actor === 'main') {
    return { role, kind: 'main', name: actorName ? t('主线 · {{name}}', { name: actorName }) : t('主线'), detail: 'main' };
  }
  if (actor.startsWith('sprite:')) {
    const id = actor.slice('sprite:'.length);
    return { role, kind: 'sprite', name: actorName ? t('精灵 · {{name}}', { name: actorName }) : t('精灵 · {{name}}', { name: id }), detail: actor };
  }
  if (actor.startsWith('bubble:')) {
    const id = actor.slice('bubble:'.length);
    return { role, kind: 'bubble', name: t('泡泡 · {{id}}', { id }), detail: actor };
  }
  return { role, kind: 'none', name: actorName || actor, detail: actor };
}

function ChannelTrafficPanel({ data, error }: { data: Json | null; error: string }) {
  const [query, setQuery] = useState('');
  const [direction, setDirection] = useState('');
  const [status, setStatus] = useState('');
  const [actorFilter, setActorFilter] = useState('');
  const entries = data?.entries || [];
  const actorOptions = useMemo<SelectEntry[]>(() => {
    const spriteActors = new Map<string, string>();
    let hasBubble = false;
    for (const entry of entries) {
      const actor = String(entry.actor || '').trim();
      if (actor.startsWith('sprite:')) {
        if (!spriteActors.has(actor)) {
          spriteActors.set(actor, String(entry.actor_name || actor.slice('sprite:'.length)));
        }
      } else if (actor.startsWith('bubble:')) {
        hasBubble = true;
      }
    }
    const base: SelectEntry[] = [
      { value: '', label: t('全部搭档端') },
      { value: 'main', label: t('主线') },
    ];
    if (spriteActors.size > 0) {
      base.push({
        label: t('精灵'),
        options: [
          { value: 'sprite', label: t('全部精灵') },
          ...[...spriteActors.entries()].map(([value, label]) => ({ value, label })),
        ],
      });
    }
    if (hasBubble) base.push({ value: 'bubble', label: t('泡泡') });
    return base;
  }, [entries]);
  const filtered = entries.filter((entry: Json) => {
    if (direction && entry.direction !== direction) return false;
    if (status && entry.status !== status) return false;
    if (actorFilter) {
      const actor = String(entry.actor || '');
      if (actorFilter === 'sprite') { if (!actor.startsWith('sprite:')) return false; }
      else if (actorFilter === 'bubble') { if (!actor.startsWith('bubble:')) return false; }
      else if (actor !== actorFilter) return false;
    }
    return !query || `${entry.channel} ${entry.participant_id} ${entry.actor || ''} ${entry.actor_name || ''} ${entry.source} ${entry.reason}`.toLowerCase().includes(query.toLowerCase());
  });
  return <Panel title="消息流量" note="记录所有信道的收发结果、搭档端归属与策略拒绝；只保存元数据，不保存消息正文、附件内容或凭据。" className="channel-traffic-panel">
    <div className="traffic-filters"><label><Search size={14} /><input value={query} onChange={event => setQuery(event.target.value)} placeholder={t('搜索信道、对象、搭档端或来源')} /></label><Select aria-label={t('方向')} value={direction} onChange={setDirection} options={[{ value: '', label: t('全部方向') }, { value: 'inbound', label: t('入站') }, { value: 'outbound', label: t('出站') }]} /><Select aria-label={t('搭档端')} value={actorFilter} onChange={setActorFilter} options={actorOptions} /><Select aria-label={t('状态')} value={status} onChange={setStatus} options={[{ value: '', label: t('全部状态') }, ...Object.entries(TRAFFIC_STATUSES).map(([value, label]) => ({ value, label: t(label) }))]} /><span>{t('{{count}} 条记录', { count: filtered.length })}</span></div>
    {!data ? <Loading error={error} /> : filtered.length ? <div className="traffic-table"><div className="traffic-row traffic-head"><span>{t('时间')}</span><span>{t('方向')}</span><span>{t('搭档端（发 / 收）')}</span><span>{t('信道')}</span><span>{t('对端地址')}</span><span>{t('结果')}</span><span>{t('来源 / 原因')}</span></div>{filtered.map((entry: Json, index: number) => {
      const actorInfo = trafficActorLabel(entry);
      return <article className={`traffic-row ${entry.status || 'unknown'}`} key={`${entry.ts}-${index}`}><time title={formatDateTime(entry.ts)}><b>{formatTime(entry.ts, [], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}</b><small>{formatDate(entry.ts)}</small></time><span className={`traffic-direction ${entry.direction || ''}`}>{t(TRAFFIC_DIRECTIONS[entry.direction] || entry.direction || '未知')}</span><span className={`traffic-actor ${actorInfo.kind}`} title={actorInfo.detail}>{actorInfo.kind !== 'none' && <em className="traffic-actor-role">{actorInfo.role}</em>}<span>{actorInfo.name}</span></span><code>{entry.channel || '—'}</code><code title={entry.participant_id}>{entry.participant_id || '—'}</code><b className="traffic-result">{t(TRAFFIC_STATUSES[entry.status] || entry.status || '未知')}</b><small className="traffic-source">{t(TRAFFIC_SOURCES[entry.source] || entry.source || '未知')}{entry.reason ? ` · ${t(TRAFFIC_REASONS[entry.reason] || entry.reason)}` : ''}</small></article>;
    })}</div> : <Empty text="没有符合当前筛选条件的消息流量记录。" />}
  </Panel>;
}

export function Audit() {
  const audit = useLoad(() => api<Json>('/api/admin/audit?limit=300'), []);
  const diagnostics = useLoad(() => api<Json>('/api/admin/diagnostics/tasks'), []);
  const traffic = useLoad(() => api<Json>('/api/admin/channel-traffic?limit=500'), []);
  const [tab, setTab] = useState<'audit' | 'runtime' | 'traffic'>('audit');
  const [query, setQuery] = useState('');
  const [result, setResult] = useState('');
  useEffect(() => {
    if (tab !== 'traffic') return;
    const timer = window.setInterval(() => void traffic.reload(), 5_000);
    return () => window.clearInterval(timer);
  }, [tab, traffic.reload]);
  const entries = audit.data?.entries || [];
  const today = localDateKey();
  const todayCount = entries.filter((entry: Json) => localDateKey(entry.ts) === today).length;
  const failed = entries.filter((entry: Json) => entry.result !== 'ok').length;
  const sources = new Set(entries.map((entry: Json) => entry.source).filter(Boolean)).size;
  const filtered = entries.filter((entry: Json) => {
    const matchesResult = !result || (result === 'ok' ? entry.result === 'ok' : entry.result !== 'ok');
    return matchesResult && (!query || JSON.stringify(entry).toLowerCase().includes(query.toLowerCase()));
  });
  const refresh = () => tab === 'audit' ? audit.reload() : tab === 'runtime' ? diagnostics.reload() : traffic.reload();
  return <div className="audit-workspace">
    <section className="audit-vitals">
      <article><ShieldCheck size={17} /><span>{t('今日操作')}</span><b>{todayCount}</b><small>{t('最近保留 {{count}} 条', { count: entries.length })}</small></article>
      <article className={failed ? 'alert' : ''}><TriangleAlert size={17} /><span>{t('异常结果')}</span><b>{failed}</b><small>{failed ? t('需要检查失败记录') : t('没有操作失败')}</small></article>
      <article><TerminalSquare size={17} /><span>{t('活跃任务')}</span><b>{diagnostics.data?.pending ?? '—'}</b><small>{t('事件循环中的等待任务')}</small></article>
      <article><Fingerprint size={17} /><span>{t('操作来源')}</span><b>{sources}</b><small>{t('不同客户端地址')}</small></article>
    </section>
    <div className="audit-switcher"><div><button className={tab === 'audit' ? 'active' : ''} onClick={() => setTab('audit')}><ShieldCheck size={15} />{t('操作时间线')}</button><button className={tab === 'traffic' ? 'active' : ''} onClick={() => setTab('traffic')}><MessagesSquare size={15} />{t('消息流量')}</button><button className={tab === 'runtime' ? 'active' : ''} onClick={() => setTab('runtime')}><Activity size={15} />{t('运行诊断')}</button></div><button className="icon-btn" title={t('刷新当前视图')} aria-label={t('刷新当前视图')} onClick={() => void refresh()}><RefreshCw size={15} /></button></div>
    {tab === 'audit' ? <Panel title="管理员操作时间线" note="只记录操作元数据，不包含令牌、密钥和完整正文。" className="audit-panel">
      <div className="audit-filters"><label><Search size={14} /><input aria-label={t('搜索审计记录')} value={query} onChange={event => setQuery(event.target.value)} placeholder={t('搜索操作、目标或来源')} /></label><Select aria-label={t('筛选审计结果')} value={result} onChange={setResult} options={[{ value: '', label: t('全部结果') }, { value: 'ok', label: t('仅成功') }, { value: 'failed', label: t('仅异常') }]} /><span>{t('{{count}} 条记录', { count: filtered.length })}</span></div>
      {!audit.data ? <Loading error={audit.error} /> : filtered.length ? <div className="audit-timeline">{filtered.map((entry: Json, index: number) => {
        const actionParts = String(entry.action || 'unknown').split('.');
        const area = actionParts.shift() || 'system';
        const action = actionParts.join(' · ') || entry.action;
        return <article key={entry.ts + '-' + index} className={entry.result === 'ok' ? 'ok' : 'failed'}><div className="audit-rail"><i /></div><time><b>{formatTime(entry.ts, [], { hour: '2-digit', minute: '2-digit' })}</b><span>{formatDate(entry.ts)}</span></time><div className="audit-event"><header><span>{area}</span><b>{action}</b><i>{entry.result === 'ok' ? t('成功') : entry.result}</i></header><code>{entry.target || '—'}</code>{entry.detail && <p>{entry.detail}</p>}<footer>{t('来源')} {entry.source || 'unknown'}</footer></div></article>;
      })}</div> : <Empty text="没有符合当前筛选条件的审计记录。" />}
    </Panel> : tab === 'runtime' ? <Panel title="事件循环诊断" note="pending 通常表示任务正在等待消息或定时器，并不等同于故障。" className="runtime-diagnostics">
      {!diagnostics.data ? <Loading error={diagnostics.error} /> : <><div className="runtime-callout"><Activity size={20} /><div><b>{t('{{count}} 个任务正在等待', { count: diagnostics.data.pending })}</b><span>{t('共采样 {{count}} 个后台任务；展开条目查看完整快照。', { count: diagnostics.data.total })}</span></div></div><div className="runtime-task-grid">{diagnostics.data.tasks.map((task: Json, index: number) => <details key={(task.name || 'task') + '-' + index} className={task.current ? 'current' : task.done ? 'done' : ''}><summary><span className="task-signal"><i /></span><div><b>{task.name || 'task-' + index}</b><code>{task.coro || 'unknown coroutine'}</code></div><span className="task-state">{task.current ? t('当前请求') : task.done ? t('已完成') : t('等待中')}</span></summary><div className="task-waiting"><span>{t('等待位置')}</span><code>{task.waiting_at || t('暂无等待位置；任务可能尚未开始或正在等待底层 I/O')}</code><pre>{JSON.stringify(task, null, 2)}</pre></div></details>)}</div></>}
    </Panel> : <ChannelTrafficPanel data={traffic.data} error={traffic.error} />}
  </div>;
}
