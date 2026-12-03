import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Activity,
  Bell,
  Check,
  ChevronDown,
  ChevronUp,
  Inbox,
  KeyRound,
  Lock,
  LockOpen,
  MessagesSquare,
  Pencil,
  Plus,
  RefreshCw,
  Save,
  Send,
  ShieldCheck,
  Trash2,
  TriangleAlert,
  X,
} from 'lucide-react';

import { formatDateTime } from '../../lib/dateTime';
import { t } from '../../i18n/admin';
import { Select } from '../Select';
import { Empty, Field, Loading, Panel, TabBar, api, useLoad, useUrlParam, useUrlTab } from '../primitives';
import { sortSprites, type SpriteListItem } from '../sprites';
import {
  createRoom,
  deleteRoom,
  fetchAttentionSnapshot,
  fetchCommunicationToken,
  fetchMailboxUnread,
  fetchRoomMessages,
  fetchRooms,
  postRoomMessage,
  rollbackAttentionPolicy,
  saveAttentionChannelMode,
  saveAttentionFocus,
  setAttentionLock,
  updateRoom,
} from './api';
import {
  ATTENTION_MODES,
  ATTENTION_OWNER_PATTERN,
  ATTENTION_ROUTE_LABEL,
  ATTENTION_RULE_KIND_LABEL,
  FEEDBACK_VERDICT_LABEL,
  attentionModeLabel,
  buildAttentionChannelRows,
  decisionPreview,
  formatWeight,
  normalizeMaxAutoHops,
  roomMemberKindLabel,
  roomMemberSpriteId,
  roomPolicyLabel,
  roomSenderMember,
  sortAttentionOwners,
  speakerKindLabel,
  unreadTotal,
  weightEntries,
  type AttentionChannelRow,
  type AttentionInspection,
  type AttentionMode,
  type AttentionRule,
  type AttentionSnapshot,
  type RoomCreateDraft,
  type RoomDefaultUnmentionedPolicy,
  type RoomMember,
  type RoomMessage,
  type RoomPostResult,
  type RoomRecord,
  type RoomUpdateDraft,
  type SpriteRoomChoice,
  type UnreadChannelSummary,
} from './model';
import './attention.css';

type AttentionTab = 'attention' | 'rooms';
const ATTENTION_TABS: readonly AttentionTab[] = ['attention', 'rooms'];

function ownerLabel(ownerId: string, spriteNames: ReadonlyMap<string, string>, hostName: string): string {
  if (ownerId === 'main') return hostName ? `${t('主线')} · ${hostName}` : t('主线');
  if (ownerId.startsWith('sprite:')) {
    const spriteId = ownerId.slice('sprite:'.length);
    return spriteNames.get(spriteId) ? `${spriteNames.get(spriteId)} · ${spriteId}` : spriteId;
  }
  return ownerId;
}

function spriteChoice(item: SpriteListItem): SpriteRoomChoice {
  return {
    id: item.manifest.id,
    name: item.manifest.name || item.manifest.id,
    participant_id: `sprite:${item.manifest.id}`,
    attention_mode: 'mention_or_badge',
  };
}

function roomSpriteMembers(room: RoomRecord): RoomMember[] {
  return room.members.filter(member => member.kind === 'sprite');
}

function roomPassiveMembers(room: RoomRecord): RoomMember[] {
  return room.members.filter(member => member.kind === 'user' || member.kind === 'local_agent');
}

export function AttentionRoomsPage({ hostName }: { hostName: string }) {
  const [tab, setTab] = useUrlTab<AttentionTab>('attention_tab', ATTENTION_TABS, 'attention');
  return <div className="attention-rooms-page page-stack">
    <section className="attention-page-hero">
      <div className="attention-hero-copy">
        <p className="eyebrow">{t('注意力与群聊')}</p>
        <h2>{t('看见每一次被打断，也看见每一段群聊')}</h2>
        <p>{t('检查主线与精灵的注意力策略、未读信箱与 L0 人类锁，并管理跨生命的群聊房间。')}</p>
      </div>
      <div className="attention-hero-mark" aria-hidden="true">
        <Activity size={30} /><i /><i />
      </div>
    </section>
    <div className="attention-view-switch">
      <TabBar
        label={t('注意力与群聊视图')}
        value={tab}
        onChange={setTab}
        items={[
          { id: 'attention', label: t('注意力'), icon: Bell },
          { id: 'rooms', label: t('群聊房间'), icon: MessagesSquare },
        ]}
      />
    </div>
    {tab === 'attention' ? <AttentionView hostName={hostName} /> : <RoomsView hostName={hostName} />}
  </div>;
}

function AttentionView({ hostName }: { hostName: string }) {
  const [ownerParam, setOwnerParam] = useUrlParam('attention_owner', ATTENTION_OWNER_PATTERN);
  const snapshot = useLoad(() => (async () => {
    const token = await fetchCommunicationToken();
    return fetchAttentionSnapshot(token);
  })(), []);
  const spriteList = useLoad(
    () => api<{ sprites: SpriteListItem[] }>('/api/admin/sprites'),
    [],
  );
  const owners = snapshot.data?.owners || [];
  const selected = owners.find(owner => owner.owner_id === ownerParam)
    || owners.find(owner => owner.owner_id === 'main')
    || owners[0]
    || null;
  const selectedOwnerId = selected?.owner_id || '';
  const unread = useLoad(
    () => (selectedOwnerId
      ? (async () => {
          const token = await fetchCommunicationToken();
          return fetchMailboxUnread(token, selectedOwnerId);
        })()
      : Promise.resolve([] as UnreadChannelSummary[])),
    [selectedOwnerId],
  );
  const spriteNames = useMemo(() => new Map(
    (spriteList.data?.sprites || []).map(item => [item.manifest.id, item.manifest.name || item.manifest.id]),
  ), [spriteList.data]);
  const [actionMessage, setActionMessage] = useState('');
  const [actionError, setActionError] = useState('');

  useEffect(() => {
    if (selected && selected.owner_id !== ownerParam) setOwnerParam(selected.owner_id);
  }, [ownerParam, selected, setOwnerParam]);

  const applyInspection = useCallback((inspection: AttentionInspection) => {
    snapshot.setData(current => current
      ? {
          ...current,
          owners: sortAttentionOwners(
            current.owners.map(owner => owner.owner_id === inspection.owner_id ? inspection : owner),
          ),
        }
      : current);
    void unread.reload();
  }, [snapshot, unread]);

  const refresh = () => {
    void snapshot.reload();
    void unread.reload();
  };

  if (snapshot.loading && !snapshot.data) {
    return <Loading />;
  }
  if (snapshot.error && !snapshot.data) {
    return <Loading error={snapshot.error} />;
  }
  if (!selected) {
    return <Panel title={t('注意力快照')} note={t('当前实例还没有可用的注意力归属者。')}>
      <Empty text={t('还没有注意力归属者。启动主线或创建一个精灵后，这里会显示它们的策略。')} />
    </Panel>;
  }

  const feedback = selected.feedback_stats;
  const channelRows = buildAttentionChannelRows(selected, unread.data || []);

  return <>
    <Panel
      title={t('注意力控制台')}
      note={t('切换主线或精灵，检查注意力策略和未读信箱；修改会立即生效。')}
      action={<button className="ghost mini" onClick={refresh} disabled={snapshot.loading || unread.loading}><RefreshCw size={14} />{t('刷新快照')}</button>}
    >
      <div className="attention-owner-bar">
        <label className="attention-owner-picker">
          <span>{t('归属者')}</span>
          <Select
            value={selected.owner_id}
            onChange={setOwnerParam}
            options={owners.map(owner => ({
              value: owner.owner_id,
              label: ownerLabel(owner.owner_id, spriteNames, hostName),
            }))}
          />
        </label>
        <div className="attention-owner-meta">
          <span><small>{t('策略版本')}</small><b>v{selected.version}</b></span>
          <span><small>{t('更新于')}</small><b>{selected.updated_at ? formatDateTime(selected.updated_at) : '—'}</b></span>
          <span><small>{t('未读总数')}</small><b>{unreadTotal(unread.data || [])}</b></span>
        </div>
      </div>
      <div className="attention-focus-strip">
        <div><span>{t('活跃焦点')}</span><b>{selected.active_focus.length ? t('{{count}} 项', { count: selected.active_focus.length }) : t('未设置')}</b></div>
        <div className="attention-focus-chips">
          {selected.active_focus.length
            ? selected.active_focus.map(item => <span key={item}>{item}</span>)
            : <small>{t('没有活跃焦点；注意力会更依赖默认信道模式和权重。')}</small>}
        </div>
      </div>
      {(actionMessage || actionError) && <div className={'notice ' + (actionError ? 'error' : 'success')}>
        {actionError ? <TriangleAlert size={15} /> : <Check size={15} />}
        <span>{actionError || actionMessage}</span>
      </div>}
    </Panel>

    <div className="attention-stat-grid">
      <article><span>{t('有帮助')}</span><b>{feedback.helpful}</b><small>{t(FEEDBACK_VERDICT_LABEL.helpful)}</small></article>
      <article><span>{t('误报')}</span><b>{feedback.false_positive}</b><small>{t(FEEDBACK_VERDICT_LABEL.false_positive)}</small></article>
      <article><span>{t('漏掉紧急')}</span><b>{feedback.missed_urgent}</b><small>{t(FEEDBACK_VERDICT_LABEL.missed_urgent)}</small></article>
      <article><span>{t('延后合适')}</span><b>{feedback.ok_deferred}</b><small>{t(FEEDBACK_VERDICT_LABEL.ok_deferred)}</small></article>
    </div>

    <div className="attention-layout">
      <div className="attention-column">
        <FocusEditor
          owner={selected}
          onUpdated={inspection => {
            applyInspection(inspection);
            setActionError('');
            setActionMessage(t('活跃焦点已保存。'));
          }}
          onError={message => { setActionMessage(''); setActionError(message); }}
        />
        <Panel
          title={t('未读信箱与信道模式')}
          note={t('按信道查看未读、提及和 L0 人类锁。锁定后该信道的默认模式会被人类锁覆盖。')}
          action={<button className="ghost mini" onClick={() => void unread.reload()} disabled={unread.loading}><RefreshCw size={14} />{t('刷新未读')}</button>}
        >
          {unread.loading && !unread.data ? <Loading /> : unread.error && !unread.data
            ? <Loading error={unread.error} />
            : channelRows.length
              ? <div className="attention-channel-list">
                  {channelRows.map(row => <ChannelAttentionCard
                    key={row.channel_key}
                    owner={selected}
                    row={row}
                    onUpdated={inspection => {
                      applyInspection(inspection);
                      setActionError('');
                      setActionMessage(t('信道注意力设置已保存。'));
                    }}
                    onError={message => { setActionMessage(''); setActionError(message); }}
                  />)}
                </div>
              : <Empty text={t('还没有任何信道的注意力记录。收到消息后，这里会显示未读和模式。')} />}
        </Panel>
        <Panel title={t('软规则')} note={t('软规则会按关键词、发送者或信道调整显著度，并可指定路由。')}>
          {selected.rules.length
            ? <div className="attention-rule-list">{selected.rules.map(rule => <RuleRow key={rule.id} rule={rule} />)}</div>
            : <Empty text={t('还没有软规则。可以在精灵沟通中或后续版本里添加关键词、发送者或信道规则。')} />}
        </Panel>
      </div>
      <div className="attention-column">
        <WeightsPanel title={t('发送者权重')} note={t('反馈会改变这些权重。')} record={selected.sender_weights} />
        <WeightsPanel title={t('信道权重')} note={t('按信道累计的注意力修正。')} record={selected.channel_weights} />
        <RecentDecisionsPanel decisions={selected.recent_decisions} />
        <HistoryPanel owner={selected} onUpdated={inspection => {
          applyInspection(inspection);
          setActionError('');
          setActionMessage(t('已回滚到选定的策略版本。'));
        }} onError={message => { setActionMessage(''); setActionError(message); }} />
      </div>
    </div>
  </>;
}

function FocusEditor({
  owner,
  onUpdated,
  onError,
}: {
  owner: AttentionInspection;
  onUpdated: (inspection: AttentionInspection) => void;
  onError: (message: string) => void;
}) {
  const [focus, setFocus] = useState<string[]>(owner.active_focus);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setFocus(owner.active_focus);
    setDraft('');
  }, [owner.active_focus, owner.owner_id, owner.version]);

  const dirty = focus.join('\u0000') !== owner.active_focus.join('\u0000');
  const add = () => {
    const value = draft.trim();
    if (!value) return;
    setFocus(current => current.includes(value) ? current : [...current, value]);
    setDraft('');
  };
  const save = async () => {
    setBusy(true);
    try {
      onUpdated(await saveAttentionFocus(owner.owner_id, focus));
    } catch (error) {
      onError(error instanceof Error ? error.message : t('保存失败'));
    } finally {
      setBusy(false);
    }
  };

  return <Panel
    title={t('活跃焦点')}
    note={t('主动任务或主题会提高相关信道的显著度；保存后立即生效。')}
    action={<button className="primary mini" onClick={() => void save()} disabled={busy || !dirty}><Save size={14} />{t(busy ? '正在保存…' : '保存焦点')}</button>}
  >
    <div className="attention-focus-editor">
      {focus.length
        ? <div className="attention-focus-list">{focus.map(item => <span key={item}>
            {item}
            <button type="button" aria-label={t('移除焦点 {{item}}', { item })} title={t('移除焦点')} onClick={() => setFocus(current => current.filter(value => value !== item))}><X size={12} /></button>
          </span>)}</div>
        : <small className="attention-muted">{t('尚未设置活跃焦点。')}</small>}
      <form className="attention-focus-add" onSubmit={event => { event.preventDefault(); add(); }}>
        <input
          value={draft}
          maxLength={120}
          onChange={event => setDraft(event.target.value)}
          placeholder={t('例如：发布前的回归测试')}
          aria-label={t('添加活跃焦点')}
        />
        <button type="submit" className="ghost mini" disabled={!draft.trim()}><Plus size={14} />{t('添加')}</button>
      </form>
      <small className="attention-muted">{t('焦点可以是任务、主题或你希望她优先照看的对象。')}</small>
    </div>
  </Panel>;
}

function ChannelAttentionCard({
  owner,
  row,
  onUpdated,
  onError,
}: {
  owner: AttentionInspection;
  row: AttentionChannelRow;
  onUpdated: (inspection: AttentionInspection) => void;
  onError: (message: string) => void;
}) {
  const [lockMode, setLockMode] = useState<AttentionMode>(row.mode);
  const [reason, setReason] = useState('');
  const [modeBusy, setModeBusy] = useState(false);
  const [lockBusy, setLockBusy] = useState(false);
  const [notice, setNotice] = useState('');

  useEffect(() => {
    setLockMode(row.mode);
  }, [row.mode, row.locked]);

  const changeMode = async (mode: AttentionMode) => {
    setModeBusy(true);
    setNotice('');
    try {
      onUpdated(await saveAttentionChannelMode(owner.owner_id, row.channel_key, mode));
      setNotice(t('信道模式已更新。'));
    } catch (error) {
      onError(error instanceof Error ? error.message : t('操作失败'));
    } finally {
      setModeBusy(false);
    }
  };

  const toggleLock = async () => {
    setLockBusy(true);
    setNotice('');
    try {
      onUpdated(await setAttentionLock(
        owner.owner_id,
        row.channel_key,
        row.locked ? null : lockMode,
        row.locked ? '' : reason,
      ));
      setReason('');
      setNotice(row.locked ? t('L0 人类锁已解除。') : t('L0 人类锁已设置。'));
    } catch (error) {
      onError(error instanceof Error ? error.message : t('操作失败'));
    } finally {
      setLockBusy(false);
    }
  };

  return <article className={'attention-channel' + (row.locked ? ' locked' : '')}>
    <header>
      <div>
        <span className="attention-channel-label"><Inbox size={14} />{row.channel_label}</span>
        <code title={row.channel_key}>{row.channel_key}</code>
      </div>
      <div className="attention-channel-count"><b>{row.unread_count}</b><small>{t('未读')}</small></div>
    </header>
    <div className="attention-channel-facts">
      <span><b>{row.mention_count}</b>{t('提及')}</span>
      <span>{t('游标 {{read}} / {{latest}}', { read: row.last_read_seq, latest: row.latest_seq })}</span>
      <span>{row.latest_at ? formatDateTime(row.latest_at) : t('暂无消息')}</span>
      {row.locked && <span className="attention-lock-badge"><KeyRound size={12} />{t('L0 人类锁')}</span>}
    </div>
    {row.latest_speakers.length > 0 && <p className="attention-channel-speakers">{t('最近发言')}: {row.latest_speakers.join(' · ')}</p>}
    <div className="attention-channel-controls">
      <label>
        <span>{t('信道模式')}</span>
        {row.locked
          ? <span className="attention-mode-static">{t(attentionModeLabel(row.mode))}</span>
          : <Select
              value={row.mode}
              onChange={value => {
                if (!modeBusy) void changeMode(value as AttentionMode);
              }}
              options={ATTENTION_MODES.map(mode => ({ value: mode, label: t(attentionModeLabel(mode)) }))}
            />}
      </label>
      {row.locked
        ? <div className="attention-lock-panel">
            <span><Lock size={14} />{t('已锁定：{{mode}}', { mode: t(attentionModeLabel(row.mode)) })}</span>
            <small>{row.reason || t('未填写锁定原因')}</small>
            <button type="button" className="ghost mini" disabled={lockBusy} onClick={() => void toggleLock()}><LockOpen size={14} />{t(lockBusy ? '正在解除…' : '解除 L0 锁')}</button>
          </div>
        : <div className="attention-lock-form">
            <label>
              <span>{t('锁定时模式')}</span>
              <Select
                value={lockMode}
                onChange={value => setLockMode(value as AttentionMode)}
                options={ATTENTION_MODES.map(mode => ({ value: mode, label: t(attentionModeLabel(mode)) }))}
              />
            </label>
            <label>
              <span>{t('锁定原因')}</span>
              <input value={reason} maxLength={200} onChange={event => setReason(event.target.value)} placeholder={t('谁要求锁住这个信道？')} />
            </label>
            <button type="button" className="ghost mini" disabled={lockBusy} onClick={() => void toggleLock()}><KeyRound size={14} />{t(lockBusy ? '正在锁定…' : '锁定 L0')}</button>
          </div>}
    </div>
    {notice && <small className="attention-inline-success"><Check size={12} />{notice}</small>}
  </article>;
}

function RuleRow({ rule }: { rule: AttentionRule }) {
  return <article className="attention-rule">
    <span className="attention-rule-kind">{t(ATTENTION_RULE_KIND_LABEL[rule.kind])}</span>
    <code>{rule.pattern}</code>
    <div>
      {rule.route && <span className={'attention-route route-' + rule.route}>{t(ATTENTION_ROUTE_LABEL[rule.route])}</span>}
      {rule.delta !== undefined && <span>{t('显著度 {{delta}}', { delta: rule.delta > 0 ? `+${rule.delta}` : String(rule.delta) })}</span>}
      {rule.enabled === false && <span>{t('已停用')}</span>}
    </div>
  </article>;
}

function WeightsPanel({
  title,
  note,
  record,
}: {
  title: string;
  note: string;
  record: Record<string, number>;
}) {
  const entries = weightEntries(record);
  const max = Math.max(1, ...entries.map(entry => Math.abs(entry.value)));
  return <Panel title={title} note={note}>
    {entries.length
      ? <div className="attention-weights">{entries.map(entry => <div key={entry.key}>
          <span title={entry.key}>{entry.key}</span>
          <i><em style={{ width: `${Math.max(4, Math.abs(entry.value) / max * 100)}%` }} /></i>
          <b>{formatWeight(entry.value)}</b>
        </div>)}</div>
      : <Empty text={t('还没有学习到权重。更多的注意力反馈会在这里留下轨迹。')} />}
  </Panel>;
}

function RecentDecisionsPanel({ decisions }: { decisions: AttentionInspection['recent_decisions'] }) {
  return <Panel title={t('最近决策归因')} note={t('每条决策的显著度、路由和原因都会保留一段时间，方便核对注意力是否合理。')}>
    {decisions.length
      ? <div className="attention-decisions">{decisions.map(record => <article className="attention-decision" key={record.decision.event_id || record.at}>
          <header>
            <span className={'attention-route route-' + record.decision.route}>{t(ATTENTION_ROUTE_LABEL[record.decision.route])}</span>
            <b>{record.input.channel_label || record.input.channel_key || t('未知信道')}</b>
            <time>{record.at ? formatDateTime(record.at) : '—'}</time>
          </header>
          <p><strong>{record.input.speaker_name || record.input.speaker_id || t('未知发送者')}</strong>：{decisionPreview(record.input.content) || t('没有内容预览')}</p>
          <div className="attention-decision-facts">
            <span>{t('显著度')} <b>{record.decision.salience.toFixed(2)}</b></span>
            <span>{t('未读 {{count}}', { count: record.input.unread_count })}</span>
            {record.decision.locked_by_l0 && <span className="attention-lock-badge"><KeyRound size={12} />{t('L0 覆盖')}</span>}
          </div>
          {record.decision.reasons.length > 0 && <ul>
            {record.decision.reasons.map((reason, index) => <li key={`${reason.factor}-${index}`}>
              <b>{reason.factor}</b>
              <span className={reason.delta >= 0 ? 'positive' : 'negative'}>{reason.delta > 0 ? `+${reason.delta}` : reason.delta}</span>
              {reason.detail && <small>{reason.detail}</small>}
            </li>)}
          </ul>}
        </article>)}</div>
      : <Empty text={t('还没有决策记录。收到消息后，这里会显示显著度、路由和原因。')} />}
  </Panel>;
}

function HistoryPanel({
  owner,
  onUpdated,
  onError,
}: {
  owner: AttentionInspection;
  onUpdated: (inspection: AttentionInspection) => void;
  onError: (message: string) => void;
}) {
  const [busyVersion, setBusyVersion] = useState<number | null>(null);
  const versions = [...new Set(owner.history_versions)].sort((left, right) => right - left);
  const rollback = async (version: number) => {
    if (!window.confirm(t('回滚到策略 v{{version}}？当前版本 v{{current}} 会保留在历史中。', {
      version,
      current: owner.version,
    }))) return;
    setBusyVersion(version);
    try {
      onUpdated(await rollbackAttentionPolicy(owner.owner_id, version));
    } catch (error) {
      onError(error instanceof Error ? error.message : t('回滚失败'));
    } finally {
      setBusyVersion(null);
    }
  };
  return <Panel title={t('历史策略快照')} note={t('回滚会恢复信道默认、权重、焦点和软规则；人类设置的 L0 锁不会被回滚覆盖。')}>
    {versions.length
      ? <div className="attention-history">
          {versions.map(version => <div className={'attention-history-row' + (version === owner.version ? ' current' : '')} key={version}>
            <span>v{version}</span>
            <small>{version === owner.version ? t('当前策略') : t('历史快照')}</small>
            {version === owner.version
              ? <em><ShieldCheck size={13} />{t('正在使用')}</em>
              : <button type="button" className="ghost mini" disabled={busyVersion !== null} onClick={() => void rollback(version)}>
                  <RefreshCw size={13} />{t(busyVersion === version ? '正在回滚…' : '回滚到此版本')}
                </button>}
          </div>)}
        </div>
      : <Empty text={t('还没有历史策略快照。保存一次策略后，历史版本会出现在这里。')} />}
  </Panel>;
}

function RoomsView({ hostName }: { hostName: string }) {
  const roomData = useLoad(() => (async () => {
    const token = await fetchCommunicationToken();
    const [rooms, spriteData] = await Promise.all([
      fetchRooms(token),
      api<{ sprites: SpriteListItem[] }>('/api/admin/sprites'),
    ]);
    return {
      token,
      rooms,
      sprites: sortSprites(Array.isArray(spriteData.sprites) ? spriteData.sprites : []),
    };
  })(), []);
  const [creating, setCreating] = useState(false);
  const [editingId, setEditingId] = useState('');
  const [expandedId, setExpandedId] = useState('');
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');

  const refresh = useCallback(async () => {
    await roomData.reload();
  }, [roomData]);

  if (roomData.loading && !roomData.data) return <Loading />;
  if (roomData.error && !roomData.data) return <Loading error={roomData.error} />;
  const data = roomData.data;
  if (!data) return <Loading />;
  const rooms = data.rooms;
  const availableSprites = data.sprites.filter(item => item.manifest.status !== 'archived' && item.runtime.status !== 'archived');

  return <>
    <Panel
      title={t('群聊房间')}
      note={t('群聊会把用户、主线和精灵放在同一个房间里；自动接力只会在显式提及或成员模式下继续。')}
      action={<div className="attention-panel-actions">
        <button className="ghost mini" onClick={() => void refresh()} disabled={roomData.loading}><RefreshCw size={14} />{t('刷新房间')}</button>
        <button className="primary mini" onClick={() => { setCreating(true); setEditingId(''); setError(''); }}><Plus size={14} />{t('新建群聊')}</button>
      </div>}
    >
      {notice && <div className="notice success"><Check size={15} /><span>{notice}</span></div>}
      {error && <div className="notice error"><TriangleAlert size={15} /><span>{error}</span></div>}
      {creating && <RoomCreateForm
        hostName={hostName}
        sprites={availableSprites}
        token={data.token}
        onCancel={() => setCreating(false)}
        onCreated={async room => {
          setCreating(false);
          setError('');
          setNotice(t('群聊「{{name}}」已创建。', { name: room?.name || '' }));
          await refresh();
        }}
        onError={message => { setNotice(''); setError(message); }}
      />}
      {rooms.length
        ? <div className="room-grid">{rooms.map(room => <RoomCard
            key={room.id}
            room={room}
            token={data.token}
            sprites={availableSprites}
            hostName={hostName}
            expanded={expandedId === room.id}
            editing={editingId === room.id}
            onToggle={() => setExpandedId(current => current === room.id ? '' : room.id)}
            onEdit={() => {
              setEditingId(current => current === room.id ? '' : room.id);
              setExpandedId('');
              setError('');
            }}
            onSaved={async updated => {
              setEditingId('');
              setError('');
              setNotice(t('群聊「{{name}}」已更新。', { name: updated?.name || room.name }));
              await refresh();
            }}
            onDeleted={async () => {
              setEditingId('');
              if (expandedId === room.id) setExpandedId('');
              setError('');
              setNotice(t('群聊「{{name}}」已删除。', { name: room.name }));
              await refresh();
            }}
            onError={message => { setNotice(''); setError(message); }}
            onRoomChanged={async () => { await refresh(); }}
          />)}</div>
        : <Empty text={t('还没有群聊房间。新建一个房间，把主线、精灵和照看者放进同一段对话。')} />}
    </Panel>
  </>;
}

function RoomCard({
  room,
  token,
  sprites,
  hostName,
  expanded,
  editing,
  onToggle,
  onEdit,
  onSaved,
  onDeleted,
  onError,
  onRoomChanged,
}: {
  room: RoomRecord;
  token: string;
  sprites: readonly SpriteListItem[];
  hostName: string;
  expanded: boolean;
  editing: boolean;
  onToggle: () => void;
  onEdit: () => void;
  onSaved: (room: RoomRecord | null) => void | Promise<void>;
  onDeleted: () => void | Promise<void>;
  onError: (message: string) => void;
  onRoomChanged: () => void | Promise<void>;
}) {
  const [deleting, setDeleting] = useState(false);
  const remove = async () => {
    if (!window.confirm(t('删除群聊「{{name}}」？这个房间的消息记录不会从信箱中删除，但房间列表会立即移除它。', { name: room.name }))) return;
    setDeleting(true);
    try {
      await deleteRoom(token, room.id);
      await onDeleted();
    } catch (error) {
      onError(error instanceof Error ? error.message : t('删除失败'));
    } finally {
      setDeleting(false);
    }
  };

  return <article className={'room-card' + (expanded ? ' expanded' : '')}>
    <header className="room-card-head">
      <div>
        <span className="room-id">#{room.id}</span>
        <h3>{room.name}</h3>
        <p>{room.description || t('没有房间说明')}</p>
      </div>
      <div className="room-card-actions">
        <button type="button" className="ghost mini" onClick={onToggle}>
          {expanded ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
          {t(expanded ? '收起消息' : '查看消息')}
        </button>
        <button type="button" className="ghost mini" onClick={onEdit}><Pencil size={14} />{t('编辑')}</button>
        <button type="button" className="danger-outline mini" onClick={() => void remove()} disabled={deleting}><Trash2 size={14} />{t(deleting ? '正在删除…' : '删除')}</button>
      </div>
    </header>
    <div className="room-facts">
      <span><small>{t('默认策略')}</small><b>{t(roomPolicyLabel(room.default_unmentioned_policy))}</b></span>
      <span><small>{t('最大自动接力')}</small><b>{room.max_auto_hops}</b></span>
      <span><small>{t('当前自动接力')}</small><b>{room.auto_hops_count}</b></span>
      <span><small>{t('成员')}</small><b>{room.members.length}</b></span>
    </div>
    <div className="room-members">
      {room.members.length
        ? room.members.map(member => <span className={'room-member kind-' + member.kind} key={member.id}>
            <i>{t(roomMemberKindLabel(member.kind))}</i>
            <b>{member.display_name}</b>
            <small>{member.id}</small>
          </span>)
        : <small className="attention-muted">{t('这个房间还没有成员。')}</small>}
    </div>
    {editing && <RoomEditor
      room={room}
      sprites={sprites}
      hostName={hostName}
      token={token}
      onSaved={onSaved}
      onCancel={onEdit}
      onError={onError}
    />}
    {expanded && <RoomMessages
      room={room}
      token={token}
      onSent={async result => {
        await onRoomChanged();
        return result;
      }}
    />}
  </article>;
}

function SpriteMemberPicker({
  sprites,
  selected,
  onToggle,
  includeMain,
  onToggleMain,
  mainLocked = false,
}: {
  sprites: readonly SpriteListItem[];
  selected: ReadonlySet<string>;
  onToggle: (spriteId: string) => void;
  includeMain: boolean;
  onToggleMain: () => void;
  mainLocked?: boolean;
}) {
  return <div className="room-member-picker">
    <label className="room-member-option main">
      <input type="checkbox" checked={includeMain} onChange={onToggleMain} disabled={mainLocked} />
      <span><b>{t('主线')}</b><small>{t('默认接收未被提及的群聊消息')}</small></span>
    </label>
    {sprites.map(item => {
      const id = item.manifest.id;
      return <label className="room-member-option" key={id}>
        <input type="checkbox" checked={selected.has(id)} onChange={() => onToggle(id)} />
        <span><b>{item.manifest.name || id}</b><small>{t('精灵')} · {id}</small></span>
      </label>;
    })}
    {!sprites.length && <small className="attention-muted">{t('当前没有可加入的活跃精灵。')}</small>}
  </div>;
}

function RoomCreateForm({
  hostName,
  sprites,
  token,
  onCancel,
  onCreated,
  onError,
}: {
  hostName: string;
  sprites: readonly SpriteListItem[];
  token: string;
  onCancel: () => void;
  onCreated: (room: RoomRecord | null) => void | Promise<void>;
  onError: (message: string) => void;
}) {
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [policy, setPolicy] = useState<RoomDefaultUnmentionedPolicy>('main_only');
  const [maxHops, setMaxHops] = useState('4');
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);

  const toggle = (id: string) => setSelected(current => {
    const next = new Set(current);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    return next;
  });
  const submit = async () => {
    setBusy(true);
    try {
      const draft: RoomCreateDraft = {
        name,
        description,
        user: { id: 'caretaker', kind: 'user', display_name: t('照看者'), attention_mode: 'immediate' },
        main: { display_name: hostName || t('主线'), attention_mode: 'immediate' },
        sprites: sprites.filter(item => selected.has(item.manifest.id)).map(spriteChoice),
        defaultPolicy: policy,
        maxAutoHops: Number(maxHops),
      };
      await onCreated(await createRoom(token, draft));
    } catch (error) {
      onError(error instanceof Error ? error.message : t('创建失败'));
    } finally {
      setBusy(false);
    }
  };

  return <form className="room-create" onSubmit={event => { event.preventDefault(); void submit(); }}>
    <header><div><span>{t('新建群聊')}</span><h3>{t('创建一段共同对话')}</h3><p>{t('照看者和主线会自动加入，你只需要选择精灵与默认接力策略。')}</p></div><button type="button" className="icon-btn" aria-label={t('关闭新建群聊')} title={t('关闭')} onClick={onCancel}><X size={15} /></button></header>
    <div className="room-create-fields">
      <Field label={t('房间名称')} hint={t('会作为群聊标题显示。')}>
        <input autoFocus value={name} maxLength={80} onChange={event => setName(event.target.value)} placeholder={t('例如：发布前联席讨论')} />
      </Field>
      <Field label={t('房间说明')}>
        <input value={description} maxLength={240} onChange={event => setDescription(event.target.value)} placeholder={t('这个房间用来讨论什么？')} />
      </Field>
      <Field label={t('默认未提及策略')} hint={t('仅主线：未被 @ 的成员不会自动接力；按成员模式：遵循每个成员自己的注意力模式。')}>
        <Select
          value={policy}
          onChange={value => setPolicy(value as RoomDefaultUnmentionedPolicy)}
          options={(['main_only', 'member_modes'] as const).map(value => ({ value, label: t(roomPolicyLabel(value)) }))}
        />
      </Field>
      <Field label={t('最大自动接力轮数')} hint={t('0 表示关闭自动接力；上限 100。')}>
        <input type="number" min="0" max="100" value={maxHops} onChange={event => setMaxHops(event.target.value)} />
      </Field>
    </div>
    <div className="room-create-members">
      <div><b>{t('选择精灵成员')}</b><small>{t('主线与照看者始终在房间里。')}</small></div>
      <SpriteMemberPicker sprites={sprites} selected={selected} onToggle={toggle} includeMain onToggleMain={() => undefined} mainLocked />
    </div>
    <div className="room-form-actions">
      <span className="attention-muted">{t('{{count}} 位精灵将被加入', { count: selected.size })}</span>
      <div><button type="button" className="ghost" onClick={onCancel}>{t('取消')}</button><button className="primary" disabled={busy || !name.trim()}><Plus size={15} />{t(busy ? '正在创建…' : '创建群聊')}</button></div>
    </div>
  </form>;
}

function RoomEditor({
  room,
  sprites,
  hostName,
  token,
  onSaved,
  onCancel,
  onError,
}: {
  room: RoomRecord;
  sprites: readonly SpriteListItem[];
  hostName: string;
  token: string;
  onSaved: (room: RoomRecord | null) => void | Promise<void>;
  onCancel: () => void;
  onError: (message: string) => void;
}) {
  const [name, setName] = useState(room.name);
  const [description, setDescription] = useState(room.description);
  const [policy, setPolicy] = useState<RoomDefaultUnmentionedPolicy>(room.default_unmentioned_policy);
  const [maxHops, setMaxHops] = useState(String(room.max_auto_hops));
  const [includeMain, setIncludeMain] = useState(room.members.some(member => member.kind === 'main'));
  const [selected, setSelected] = useState<Set<string>>(() => new Set(
    roomSpriteMembers(room)
      .map(member => roomMemberSpriteId(member))
      .filter((id): id is string => Boolean(id)),
  ));
  const [busy, setBusy] = useState(false);
  const passiveMembers = roomPassiveMembers(room);
  const knownSpriteIds = new Set(sprites.map(item => item.manifest.id));
  const extraRoomSprites = roomSpriteMembers(room).filter(member => {
    const id = roomMemberSpriteId(member);
    return id ? !knownSpriteIds.has(id) : false;
  });

  const toggle = (id: string) => setSelected(current => {
    const next = new Set(current);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    return next;
  });
  const submit = async () => {
    setBusy(true);
    try {
      const draft: RoomUpdateDraft = {
        name,
        description,
        existingMembers: room.members,
        spriteCatalog: sprites.map(spriteChoice),
        selectedSpriteIds: [...selected],
        includeMain,
        mainDisplayName: hostName || t('主线'),
        defaultPolicy: policy,
        maxAutoHops: Number(maxHops),
      };
      await onSaved(await updateRoom(token, room.id, draft));
    } catch (error) {
      onError(error instanceof Error ? error.message : t('保存失败'));
    } finally {
      setBusy(false);
    }
  };

  return <form className="room-editor" onSubmit={event => { event.preventDefault(); void submit(); }}>
    <header><div><span>{t('编辑群聊')}</span><h3>{room.name}</h3></div><button type="button" className="icon-btn" aria-label={t('关闭编辑')} title={t('关闭')} onClick={onCancel}><X size={15} /></button></header>
    <div className="room-create-fields">
      <Field label={t('房间名称')}><input value={name} maxLength={80} onChange={event => setName(event.target.value)} /></Field>
      <Field label={t('房间说明')}><input value={description} maxLength={240} onChange={event => setDescription(event.target.value)} /></Field>
      <Field label={t('默认未提及策略')}>
        <Select
          value={policy}
          onChange={value => setPolicy(value as RoomDefaultUnmentionedPolicy)}
          options={(['main_only', 'member_modes'] as const).map(value => ({ value, label: t(roomPolicyLabel(value)) }))}
        />
      </Field>
      <Field label={t('最大自动接力轮数')} hint={t('0 表示关闭自动接力；上限 100。')}>
        <input type="number" min="0" max="100" value={maxHops} onChange={event => setMaxHops(event.target.value)} />
      </Field>
    </div>
    <div className="room-create-members">
      <div><b>{t('房间成员')}</b><small>{t('取消勾选会从房间移除；主线也可以移除。照看者和本地智能体会保留。')}</small></div>
      <SpriteMemberPicker
        sprites={sprites}
        selected={selected}
        onToggle={toggle}
        includeMain={includeMain}
        onToggleMain={() => setIncludeMain(value => !value)}
      />
      {extraRoomSprites.map(member => {
        const id = roomMemberSpriteId(member) || member.id;
        return <label className="room-member-option" key={member.id}>
          <input type="checkbox" checked={selected.has(id)} onChange={() => toggle(id)} />
          <span><b>{member.display_name}</b><small>{t('精灵')} · {id} · {t('已不在精灵目录中')}</small></span>
        </label>;
      })}
      {passiveMembers.length > 0 && <div className="room-passive-members">
        <span>{t('将保留的成员')}</span>
        {passiveMembers.map(member => <b key={member.id}>{t(roomMemberKindLabel(member.kind))} · {member.display_name}</b>)}
      </div>}
    </div>
    <div className="room-form-actions">
      <span className="attention-muted">{t('自动接力上限：{{count}} 轮', { count: normalizeMaxAutoHops(Number(maxHops)) })}</span>
      <div><button type="button" className="ghost" onClick={onCancel}>{t('取消')}</button><button className="primary" disabled={busy || !name.trim()}><Save size={15} />{t(busy ? '正在保存…' : '保存群聊')}</button></div>
    </div>
  </form>;
}

function RoomMessages({
  room,
  token,
  onSent,
}: {
  room: RoomRecord;
  token: string;
  onSent: (result: RoomPostResult) => Promise<RoomPostResult>;
}) {
  const messages = useLoad(() => fetchRoomMessages(token, room.id), [room.id, token]);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const sender = roomSenderMember(room);

  const send = async () => {
    if (!draft.trim() || busy) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const result = await postRoomMessage(token, room.id, draft, sender);
      setDraft('');
      setNotice([
        t('消息已发送：投递 {{deliveries}} 个成员，自动接力 {{hops}} 轮。', {
          deliveries: result.deliveries.length,
          hops: result.auto_hops_count,
        }),
        result.loop_breaker ? t('已触发防循环保护。') : '',
      ].filter(Boolean).join(' '));
      await messages.reload();
      await onSent(result);
    } catch (sendError) {
      setError(sendError instanceof Error ? sendError.message : t('发送失败'));
    } finally {
      setBusy(false);
    }
  };

  return <section className="room-messages">
    <header>
      <div><MessagesSquare size={15} /><b>{t('近期消息')}</b><small>{t('{{count}} 条', { count: messages.data?.length || 0 })}</small></div>
      <button type="button" className="ghost mini" onClick={() => void messages.reload()} disabled={messages.loading}><RefreshCw size={13} />{t('刷新消息')}</button>
    </header>
    {messages.loading && !messages.data
      ? <Loading />
      : messages.error && !messages.data
        ? <Loading error={messages.error} />
        : messages.data?.length
          ? <div className="room-message-list">{messages.data.map(message => <RoomMessageRow message={message} key={message.message_id || `${message.seq}-${message.id}`} />)}</div>
          : <Empty text={t('这个群聊还没有消息。发一条照看消息开始对话。')} />}
    {sender
      ? <form className="room-send" onSubmit={event => { event.preventDefault(); void send(); }}>
          <textarea value={draft} maxLength={4000} rows={2} onChange={event => setDraft(event.target.value)} placeholder={t('以「{{name}}」的身份发一条照看消息…', { name: sender.display_name })} />
          <div><small>{t('发送身份：{{kind}} · {{name}}', { kind: t(roomMemberKindLabel(sender.kind)), name: sender.display_name })}</small><button className="primary mini" disabled={busy || !draft.trim()}><Send size={14} />{t(busy ? '正在发送…' : '发送消息')}</button></div>
        </form>
      : <div className="notice amber"><TriangleAlert size={15} /><span>{t('这个房间没有用户成员，无法从后台发言。先在成员编辑中加入照看者。')}</span></div>}
    {notice && <div className="notice success"><Check size={14} /><span>{notice}</span></div>}
    {error && <div className="notice error"><TriangleAlert size={14} /><span>{error}</span></div>}
  </section>;
}

function RoomMessageRow({ message }: { message: RoomMessage }) {
  return <article className={'room-message speaker-' + message.speaker_kind}>
    <header>
      <span className="room-speaker-badge">{t(speakerKindLabel(message.speaker_kind))}</span>
      <b>{message.speaker_name}</b>
      <time>{message.created_at ? formatDateTime(message.created_at) : '—'}</time>
    </header>
    <p>{message.content}</p>
    {message.mentions.length > 0 && <small className="room-mentions">{message.mentions.map(mention => `@${mention}`).join(' ')}</small>}
  </article>;
}
