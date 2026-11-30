import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Archive,
  ArchiveRestore,
  Bot,
  Brain,
  FileText,
  ListTodo,
  MessageSquare,
  Plus,
  RefreshCw,
  Send,
  ShieldCheck,
} from 'lucide-react';
import { adminApi } from '../api/client';
import { t } from '../i18n/admin';
import { formatDateTime } from '../lib/dateTime';
import { Select } from './Select';
import {
  mergeDirectChatMessages,
  normalizeDirectChatMessages,
  spriteActiveCount,
  spriteApiPath,
  spriteChatCanSend,
  spriteMessageText,
  spriteModelLabel,
  spriteParticipantGrant,
  spriteStatus,
  spriteStatusLabel,
  type SpriteDetail,
  type SpriteDirectChatMessage,
  type SpriteListItem,
  type SpriteLogEntry,
  type SpriteStatus,
} from './sprites';

type SpriteTab = 'chat' | 'overview' | 'memory' | 'tasks' | 'bubbles' | 'logs';

const TABS: Array<{ id: SpriteTab; label: string; icon: typeof MessageSquare }> = [
  { id: 'chat', label: '直聊', icon: MessageSquare },
  { id: 'overview', label: '概览与授权', icon: ShieldCheck },
  { id: 'memory', label: '记忆', icon: Brain },
  { id: 'tasks', label: '任务与闹钟', icon: ListTodo },
  { id: 'bubbles', label: '泡泡', icon: Bot },
  { id: 'logs', label: '日志', icon: FileText },
];

const STATUS_ORDER: Record<SpriteStatus, number> = { active: 0, sleeping: 1, archived: 2 };

function splitList(value: string): string[] {
  return value
    .split(',')
    .map(item => item.trim())
    .filter(Boolean);
}

function SpriteStatusDot({ status }: { status: SpriteStatus }) {
  return <i className={`sprite-status-dot ${status}`} aria-hidden="true" />;
}

function errorText(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}

export function SpritesPage() {
  const [items, setItems] = useState<SpriteListItem[] | null>(null);
  const [listError, setListError] = useState('');
  const [selectedId, setSelectedId] = useState('');
  const [detail, setDetail] = useState<SpriteDetail | null>(null);
  const [detailError, setDetailError] = useState('');
  const [messages, setMessages] = useState<SpriteDirectChatMessage[]>([]);
  const [logs, setLogs] = useState<SpriteLogEntry[]>([]);
  const [tab, setTab] = useState<SpriteTab>('chat');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [createOpen, setCreateOpen] = useState(false);
  const [createDraft, setCreateDraft] = useState({
    name: '',
    role: '',
    system_prompt_overlay: '',
    provider: '',
    model: '',
    palaces: '',
    workspace_path: '',
    authorized_participants: '',
  });
  const [createError, setCreateError] = useState('');
  const [chatDraft, setChatDraft] = useState('');
  const [chatError, setChatError] = useState('');
  const [authorizeDraft, setAuthorizeDraft] = useState({ action: 'grant', participant_id: '' });
  const [authorizeError, setAuthorizeError] = useState('');

  const loadList = useCallback(async () => {
    setListError('');
    try {
      const result = await adminApi<{ sprites: SpriteListItem[] }>('/api/admin/sprites');
      setItems(result.sprites || []);
    } catch (error) {
      setListError(errorText(error, t('搭档列表加载失败')));
    }
  }, []);

  const loadDetail = useCallback(async (spriteId: string) => {
    if (!spriteId) return;
    setDetailError('');
    try {
      const [sprite, chat, spriteLogs] = await Promise.all([
        adminApi<{ sprite: SpriteDetail }>(spriteApiPath(spriteId)),
        adminApi<{ messages: unknown }>(spriteApiPath(spriteId, 'messages?limit=200')),
        adminApi<{ entries: SpriteLogEntry[] }>(spriteApiPath(spriteId, 'logs?limit=100')),
      ]);
      setDetail(sprite.sprite);
      setMessages(normalizeDirectChatMessages(chat.messages));
      setLogs(spriteLogs.entries || []);
    } catch (error) {
      setDetailError(errorText(error, t('搭档详情加载失败')));
    }
  }, []);

  useEffect(() => {
    void loadList();
  }, [loadList]);

  useEffect(() => {
    if (!selectedId && items && items.length > 0) {
      const first = [...items].sort((a, b) =>
        STATUS_ORDER[spriteStatus(a)] - STATUS_ORDER[spriteStatus(b)] ||
        String(b.manifest.updated_at).localeCompare(String(a.manifest.updated_at)),
      )[0];
      if (first) setSelectedId(first.manifest.id);
    }
  }, [items, selectedId]);

  useEffect(() => {
    setDetail(null);
    setMessages([]);
    setLogs([]);
    setTab('chat');
    setChatDraft('');
    setChatError('');
    setNotice('');
    setAuthorizeError('');
    if (selectedId) void loadDetail(selectedId);
  }, [loadDetail, selectedId]);

  const selectedStatus = detail ? spriteStatus(detail) : null;
  const sortedItems = useMemo(() => {
    if (!items) return null;
    return [...items].sort((a, b) =>
      STATUS_ORDER[spriteStatus(a)] - STATUS_ORDER[spriteStatus(b)] ||
      String(b.manifest.updated_at).localeCompare(String(a.manifest.updated_at)),
    );
  }, [items]);

  const refreshAll = async () => {
    await loadList();
    if (selectedId) await loadDetail(selectedId);
  };

  const createSprite = async () => {
    setCreateError('');
    if (!createDraft.name.trim() || !createDraft.role.trim()) {
      setCreateError(t('名字和一句话职责不能为空。'));
      return;
    }
    setBusy(true);
    try {
      const result = await adminApi<{ sprite: SpriteListItem }>('/api/admin/sprites', {
        method: 'POST',
        body: JSON.stringify({
          name: createDraft.name.trim(),
          role: createDraft.role.trim(),
          ...(createDraft.system_prompt_overlay.trim()
            ? { system_prompt_overlay: createDraft.system_prompt_overlay.trim() }
            : {}),
          ...(createDraft.provider.trim() ? { provider: createDraft.provider.trim() } : {}),
          ...(createDraft.model.trim() ? { model: createDraft.model.trim() } : {}),
          palaces: splitList(createDraft.palaces),
          ...(createDraft.workspace_path.trim()
            ? { workspace_path: createDraft.workspace_path.trim() }
            : {}),
          authorized_participants: splitList(createDraft.authorized_participants),
        }),
      });
      setCreateDraft({
        name: '',
        role: '',
        system_prompt_overlay: '',
        provider: '',
        model: '',
        palaces: '',
        workspace_path: '',
        authorized_participants: '',
      });
      setCreateOpen(false);
      setNotice(t('已创建精灵 {{name}}', { name: result.sprite.manifest.name }));
      await loadList();
      setSelectedId(result.sprite.manifest.id);
    } catch (error) {
      setCreateError(errorText(error, t('创建精灵失败')));
    } finally {
      setBusy(false);
    }
  };

  const setLifecycle = async (action: 'archive' | 'unarchive') => {
    if (!detail) return;
    if (action === 'archive' && !window.confirm(t('归档精灵 {{name}}？其运行态会被释放，直聊历史保留。', { name: detail.manifest.name }))) return;
    setBusy(true);
    setNotice('');
    try {
      const result = await adminApi<{ sprite: SpriteListItem }>(
        spriteApiPath(detail.manifest.id, action),
        { method: 'POST' },
      );
      setDetail(current => current ? { ...current, manifest: result.sprite.manifest, runtime: result.sprite.runtime } : current);
      setNotice(t(action === 'archive' ? '精灵已归档' : '精灵已唤醒'));
      await loadList();
    } catch (error) {
      setNotice(errorText(error, t('操作失败')));
    } finally {
      setBusy(false);
    }
  };

  const applyAuthorize = async (action: string, participant: string) => {
    if (!detail) return;
    setBusy(true);
    setAuthorizeError('');
    try {
      const result = await adminApi<{ sprite: SpriteListItem }>(
        spriteApiPath(detail.manifest.id, 'authorize'),
        {
          method: 'POST',
          body: JSON.stringify({ action, participant_id: participant }),
        },
      );
      setDetail(current => current ? { ...current, manifest: result.sprite.manifest, runtime: result.sprite.runtime } : current);
      setAuthorizeDraft({ action: 'grant', participant_id: '' });
      setNotice(t(action === 'grant' ? '已授予外部通信白名单' : '已撤销外部通信白名单'));
      await loadList();
    } catch (error) {
      setAuthorizeError(errorText(error, t('授权失败')));
    } finally {
      setBusy(false);
    }
  };

  const authorize = async () => {
    if (!detail) return;
    setAuthorizeError('');
    const participant = spriteParticipantGrant(authorizeDraft.participant_id);
    if (!participant) {
      setAuthorizeError(t('请输入有效的通信对象；宿主控制通道不能授权。'));
      return;
    }
    await applyAuthorize(authorizeDraft.action, participant);
  };

  const sendMessage = async () => {
    if (!detail) return;
    const content = chatDraft.trim();
    if (!content) return;
    setChatError('');
    setBusy(true);
    try {
      const result = await adminApi<{
        message: SpriteDirectChatMessage;
        messages?: unknown;
      }>(spriteApiPath(detail.manifest.id, 'messages'), {
        method: 'POST',
        body: JSON.stringify({ content }),
      });
      const incoming = result.messages
        ? normalizeDirectChatMessages(result.messages)
        : [result.message];
      setMessages(current => mergeDirectChatMessages(current, incoming));
      setDetail(current => current ? {
        ...current,
        runtime: {
          ...current.runtime,
          direct_message_count: current.runtime.direct_message_count + 1,
        },
      } : current);
      setChatDraft('');
      void loadList();
    } catch (error) {
      setChatError(errorText(error, t('消息发送失败')));
    } finally {
      setBusy(false);
    }
  };

  const activeCount = items ? spriteActiveCount(items) : 0;

  return (
    <div className="sprite-page">
      <section className="admin-panel sprite-list-panel">
        <header>
          <div>
            <h2>{t('搭档（Sprites）')}</h2>
            <p>{t('主线之外持续存在的伙伴；休眠时零模型调用。')} {t('{{count}} 位活跃', { count: activeCount })}</p>
          </div>
          <button
            type="button"
            className="ghost mini"
            onClick={() => setCreateOpen(open => !open)}
            aria-expanded={createOpen}
          >
            <Plus size={14} />{t('新建精灵')}
          </button>
        </header>

        {createOpen && (
          <form
            className="sprite-create-form"
            onSubmit={event => { event.preventDefault(); void createSprite(); }}
          >
            <label className="field"><span>{t('名字')}</span><input required maxLength={80} value={createDraft.name} onChange={event => setCreateDraft({ ...createDraft, name: event.target.value })} placeholder={t('例如：Atlas')} /></label>
            <label className="field"><span>{t('一句话职责')}</span><input required maxLength={200} value={createDraft.role} onChange={event => setCreateDraft({ ...createDraft, role: event.target.value })} placeholder={t('例如：维护项目的长期资料')} /></label>
            <label className="field"><span>{t('专属定位与边界')}</span><textarea value={createDraft.system_prompt_overlay} onChange={event => setCreateDraft({ ...createDraft, system_prompt_overlay: event.target.value })} placeholder={t('可选：工作风格、汇报方式与行为边界')} /></label>
            <div className="field-grid">
              <label className="field"><span>{t('Provider')}</span><input value={createDraft.provider} onChange={event => setCreateDraft({ ...createDraft, provider: event.target.value })} placeholder={t('留空继承主线')} /></label>
              <label className="field"><span>{t('模型')}</span><input value={createDraft.model} onChange={event => setCreateDraft({ ...createDraft, model: event.target.value })} placeholder={t('留空继承主线')} /></label>
            </div>
            <label className="field"><span>{t('认领宫殿')}</span><input value={createDraft.palaces} onChange={event => setCreateDraft({ ...createDraft, palaces: event.target.value })} placeholder={t('逗号分隔，例如 ocean, records')} /></label>
            <label className="field"><span>{t('工作目录')}</span><input value={createDraft.workspace_path} onChange={event => setCreateDraft({ ...createDraft, workspace_path: event.target.value })} placeholder={t('留空使用当前工作区')} /></label>
            <label className="field"><span>{t('外部通信白名单')}</span><input value={createDraft.authorized_participants} onChange={event => setCreateDraft({ ...createDraft, authorized_participants: event.target.value })} placeholder={t('逗号分隔；之后可单独授权')} /></label>
            {createError && <div className="notice error" role="alert">{createError}</div>}
            <div className="panel-actions">
              <button type="button" className="ghost" onClick={() => setCreateOpen(false)}>{t('取消')}</button>
              <button type="submit" className="primary" disabled={busy}>{busy ? t('创建中…') : t('创建精灵')}</button>
            </div>
          </form>
        )}

        {listError && <div className="notice error" role="alert">{listError}</div>}
        <div className="sprite-list">
          {!sortedItems ? <div className="empty"><span>{t('正在读取搭档列表…')}</span></div>
            : sortedItems.length === 0 ? <div className="empty"><Bot size={22} /><p>{t('还没有精灵；可从泡泡升格或直接创建。')}</p></div>
              : sortedItems.map(item => {
                const status = spriteStatus(item);
                const active = item.manifest.id === selectedId;
                return (
                  <button
                    type="button"
                    className={`sprite-list-item${active ? ' active' : ''}`}
                    onClick={() => setSelectedId(item.manifest.id)}
                    key={item.manifest.id}
                  >
                    <SpriteStatusDot status={status} />
                    <span className="sprite-list-copy">
                      <b>{item.manifest.name}</b>
                      <small>{item.manifest.role || t('未填写职责')}</small>
                    </span>
                    <span className="sprite-list-meta">
                      <span>{spriteModelLabel(item)}</span>
                      <span>{t('{{count}} 个活跃泡泡', { count: item.runtime.active_bubbles })}</span>
                      <span className="sprite-list-status">{t(spriteStatusLabel(status))}</span>
                    </span>
                  </button>
                );
              })}
        </div>
      </section>

      <section className="admin-panel sprite-detail-panel">
        {!selectedId ? <div className="empty"><Bot size={24} /><p>{t('选择左侧的精灵查看详情。')}</p></div>
          : !detail ? <div className="state-box" role={detailError ? 'alert' : 'status'}>{detailError || t('正在读取搭档详情…')}</div>
            : (
              <>
                <header className="sprite-detail-header">
                  <div>
                    <span className={`sprite-detail-status ${selectedStatus}`}><SpriteStatusDot status={selectedStatus!} />{t(spriteStatusLabel(selectedStatus!))}</span>
                    <h2>{detail.manifest.name}</h2>
                    <p>{detail.manifest.role || t('未填写职责')}</p>
                    <small>{spriteModelLabel(detail)} · {t('活跃泡泡 {{count}}', { count: detail.runtime.active_bubbles })} · {t('直聊 {{count}} 条', { count: detail.runtime.direct_message_count })}</small>
                  </div>
                  <div className="row-actions">
                    <button type="button" className="ghost mini" onClick={() => void refreshAll()} disabled={busy} title={t('刷新搭档')} aria-label={t('刷新搭档')}><RefreshCw size={14} /></button>
                    {selectedStatus === 'archived'
                      ? <button type="button" className="primary mini" onClick={() => void setLifecycle('unarchive')} disabled={busy}><ArchiveRestore size={14} />{t('唤醒')}</button>
                      : <button type="button" className="danger-outline mini" onClick={() => void setLifecycle('archive')} disabled={busy}><Archive size={14} />{t('归档')}</button>}
                  </div>
                </header>

                {notice && <div className="notice success" role="status">{notice}</div>}
                {detailError && <div className="notice error" role="alert">{detailError}</div>}

                <nav className="sprite-tabs" aria-label={t('搭档视图')}>
                  {TABS.map(item => {
                    const Icon = item.icon;
                    return (
                      <button
                        type="button"
                        className={tab === item.id ? 'active' : ''}
                        onClick={() => setTab(item.id)}
                        aria-current={tab === item.id ? 'page' : undefined}
                        key={item.id}
                      >
                        <Icon size={14} />{t(item.label)}
                      </button>
                    );
                  })}
                </nav>

                {tab === 'chat' && (
                  <div className="sprite-chat">
                    <div className="sprite-chat-log">
                      {messages.length === 0 ? <div className="empty"><MessageSquare size={22} /><p>{t('还没有本机直聊记录。')}</p></div>
                        : messages.map(message => (
                          <article className={`sprite-chat-message ${message.role}`} key={message.id}>
                            <header>
                              <b>{message.role === 'caretaker' ? t('照看者') : detail.manifest.name}</b>
                              <small>{message.timestamp ? formatDateTime(message.timestamp) : ''}</small>
                            </header>
                            <p>{message.content}</p>
                          </article>
                        ))}
                    </div>
                    <form
                      className="sprite-chat-compose"
                      onSubmit={event => { event.preventDefault(); void sendMessage(); }}
                    >
                      <textarea
                        required
                        value={chatDraft}
                        onChange={event => setChatDraft(event.target.value)}
                        placeholder={spriteChatCanSend(selectedStatus!)
                          ? t('直接和这位搭档说话；消息会唤醒休眠中的精灵。')
                          : t('已归档的精灵不能接收新消息；请先唤醒。')}
                        disabled={!spriteChatCanSend(selectedStatus!) || busy}
                      />
                      <button type="submit" className="primary" disabled={!spriteChatCanSend(selectedStatus!) || busy || !chatDraft.trim()}>
                        <Send size={15} />{busy ? t('发送中…') : t('发送')}
                      </button>
                    </form>
                    {chatError && <div className="notice error" role="alert">{chatError}</div>}
                  </div>
                )}

                {tab === 'overview' && (
                  <div className="sprite-overview">
                    <dl className="sprite-facts">
                      <div><dt>{t('精灵 ID')}</dt><dd><code>{detail.manifest.id}</code></dd></div>
                      <div><dt>{t('角色定位')}</dt><dd>{detail.manifest.role || t('未填写职责')}</dd></div>
                      <div><dt>{t('模型')}</dt><dd>{spriteModelLabel(detail)}</dd></div>
                      <div><dt>{t('认领宫殿')}</dt><dd>{detail.manifest.palaces.length ? detail.manifest.palaces.join(', ') : t('未认领')}</dd></div>
                      <div><dt>{t('工作区')}</dt><dd><code>{detail.manifest.workspace_path}</code></dd></div>
                      <div><dt>{t('升格来源')}</dt><dd>{detail.manifest.promoted_from_bubble_id ? <code>{detail.manifest.promoted_from_bubble_id}</code> : t('直接创建')}</dd></div>
                      <div><dt>{t('创建时间')}</dt><dd>{detail.manifest.created_at ? formatDateTime(detail.manifest.created_at) : '—'}</dd></div>
                      <div><dt>{t('空闲唤醒')}</dt><dd>{detail.manifest.allow_tick ? t('跟随主线 tick') : t('仅显式事件或闹钟')}</dd></div>
                      <div><dt>{t('周期潜意识')}</dt><dd>{detail.manifest.enable_periodic_subconscious ? t('已开启') : t('仅压缩前总结')}</dd></div>
                    </dl>
                    {detail.manifest.system_prompt_overlay && <div className="sprite-overlay"><b>{t('专属定位与边界')}</b><pre>{detail.manifest.system_prompt_overlay}</pre></div>}

                    <div className="sprite-authorize">
                      <header><ShieldCheck size={15} /><b>{t('外部通信授权')}</b><small>{t('本机直聊不受此列表限制；外部 IM 出站始终署名精灵。')}</small></header>
                      <div className="sprite-authorize-list">
                        {detail.manifest.authorized_participants.length === 0 ? <span className="sprite-muted">{t('仅允许主线转达；没有直接外发对象。')}</span>
                          : detail.manifest.authorized_participants.map(participant => (
                            <button
                              type="button"
                              className="sprite-chip"
                              title={t('撤销授权 {{participant}}', { participant })}
                              onClick={() => { void applyAuthorize('revoke', participant); }}
                              key={participant}
                            >
                              {participant} ×
                            </button>
                          ))}
                      </div>
                      <div className="sprite-authorize-form">
                        <Select
                          aria-label={t('授权动作')}
                          value={authorizeDraft.action}
                          onChange={action => setAuthorizeDraft({ ...authorizeDraft, action })}
                          options={[
                            { value: 'grant', label: t('授予') },
                            { value: 'revoke', label: t('撤销') },
                          ]}
                        />
                        <input aria-label={t('通信对象')} value={authorizeDraft.participant_id} onChange={event => setAuthorizeDraft({ ...authorizeDraft, participant_id: event.target.value })} placeholder={t('例如 wecom:group:proj1')} />
                        <button type="button" className="ghost" disabled={busy} onClick={() => void authorize()}>{t('应用授权')}</button>
                      </div>
                      {authorizeError && <div className="notice error" role="alert">{authorizeError}</div>}
                    </div>
                  </div>
                )}

                {tab === 'memory' && (
                  <div className="sprite-memory">
                    <div className="sprite-stats">
                      <article><span>{t('短期消息')}</span><b>{detail.short_term.message_count}</b></article>
                      <article><span>{t('记忆树节点')}</span><b>{detail.short_term.tree_nodes}</b></article>
                      <article><span>{t('估算 token')}</span><b>{detail.short_term.token_estimate}</b></article>
                      <article><span>{t('运行轮次')}</span><b>{detail.runtime.cycle_count}</b></article>
                      <article><span>{t('任务')}</span><b>{detail.runtime.task_count}</b></article>
                      <article><span>{t('闹钟')}</span><b>{detail.runtime.alarm_count}</b></article>
                    </div>
                    <h3>{t('最近短期消息')}</h3>
                    <div className="sprite-message-list">
                      {detail.short_term.recent_messages.length === 0 ? <div className="empty"><Brain size={22} /><p>{t('这位搭档还没有短期记忆。')}</p></div>
                        : [...detail.short_term.recent_messages].reverse().map((message, index) => (
                          <article className="sprite-message" key={`${message.timestamp || ''}-${message.index ?? index}`}>
                            <header><b>{message.role || 'unknown'}</b><small>{message.timestamp ? formatDateTime(message.timestamp) : ''}{message.source ? ` · ${message.source}` : ''}</small></header>
                            <p>{spriteMessageText(message.content)}</p>
                          </article>
                        ))}
                    </div>
                  </div>
                )}

                {tab === 'tasks' && (
                  <div className="sprite-tasks">
                    <h3>{t('任务板')}</h3>
                    {detail.tasks.length === 0 ? <div className="empty"><ListTodo size={22} /><p>{t('这位搭档还没有任务。')}</p></div>
                      : <div className="record-list">{detail.tasks.map(task => (
                        <article className={`record task-record ${task.status}`} key={task.id}>
                          <div className="record-main">
                            <span className={`status-pill ${task.status}`}>{task.status}</span>
                            <b>{task.description}</b>
                            {task.details && <p className="record-details">{task.details}</p>}
                            <small>{task.updated_at ? formatDateTime(task.updated_at) : ''} · {task.id}</small>
                          </div>
                        </article>
                      ))}</div>}
                    <h3>{t('闹钟')}</h3>
                    {detail.alarms.length === 0 ? <div className="empty"><ListTodo size={22} /><p>{t('这位搭档还没有待触发闹钟。')}</p></div>
                      : <div className="record-list">{detail.alarms.map(alarm => (
                        <article className="record" key={alarm.id}>
                          <div className="record-main">
                            <b>{alarm.message || t('未记录事项')}</b>
                            <small>{alarm.fire_at || alarm.trigger_at ? formatDateTime(String(alarm.fire_at || alarm.trigger_at)) : ''} · {alarm.id}</small>
                          </div>
                        </article>
                      ))}</div>}
                  </div>
                )}

                {tab === 'bubbles' && (
                  <div className="sprite-bubbles">
                    <h3>{t('由这位搭档派生的泡泡')}</h3>
                    {detail.bubbles.length === 0 ? <div className="empty"><Bot size={22} /><p>{t('还没有派生泡泡。')}</p></div>
                      : <div className="record-list">{detail.bubbles.map(bubble => {
                        const id = String(bubble['id'] || '');
                        return (
                          <article className={`record task-record ${String(bubble['status'] || '')}`} key={id}>
                            <div className="record-main">
                              <span className={`status-pill ${String(bubble['status'] || '')}`}>{String(bubble['status'] || t('未知'))}</span>
                              <b>{String(bubble['goal'] || t('未记录目标'))}</b>
                              <small>{id}{bubble['created_at'] ? ` · ${formatDateTime(String(bubble['created_at']))}` : ''}</small>
                            </div>
                          </article>
                        );
                      })}</div>}
                  </div>
                )}

                {tab === 'logs' && (
                  <div className="sprite-logs">
                    <h3>{t('近期交互日志')}</h3>
                    {logs.length === 0 ? <div className="empty"><FileText size={22} /><p>{t('还没有交互日志。')}</p></div>
                      : <div className="sprite-log-list">{logs.map((entry, index) => (
                        <article className="sprite-log" key={`${entry.seq ?? 'log'}-${index}`}>
                          <header><b>{entry.type || 'unknown'}</b><small>{entry.ts ? formatDateTime(entry.ts) : ''}{entry.seq !== null && entry.seq !== undefined ? ` · #${entry.seq}` : ''}</small></header>
                          <p>{entry.preview || '—'}</p>
                        </article>
                      ))}</div>}
                  </div>
                )}
              </>
            )}
      </section>
    </div>
  );
}
