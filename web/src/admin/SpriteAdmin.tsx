/**
 * The console's sprite page: a directory on the left, one sprite's direct
 * chat, settings, memory, tasks, bubbles and logs on the right. The selected
 * sprite and tab live in the URL, so a view can be reloaded and linked to.
 */
import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  Archive, ArchiveRestore, Bot, Brain, FileText, Fingerprint, ListTodo, MessageSquare, MessagesSquare, Plus, RefreshCw, Search, Send,
  ShieldCheck, SlidersHorizontal, TriangleAlert, X,
} from 'lucide-react';
import { formatDateTime } from '../lib/dateTime';
import {
  CHAT_POLL_MS, SPRITE_DEFAULT_TAB, SPRITE_ID_PATTERN, SPRITE_TABS, mergeDirectChatMessages, normalizeDirectChatMessages,
  sortSprites, spriteApiPath, spriteChatCanSend, spriteChatThinking, spriteMatchesQuery, spriteMessageText,
  spriteModelLabel, spriteParticipantGrant, spriteStatus, spriteStatusLabel,
  SPRITE_BUBBLE_STATUS_LABEL, SPRITE_LOG_TYPE_LABEL, SPRITE_MESSAGE_ROLE_LABEL, SPRITE_TASK_STATUS_LABEL,
  type SpriteDetail, type SpriteDirectChatMessage, type SpriteListItem, type SpriteLogEntry, type SpriteManifest, type SpriteStatus,
  type SpriteTab,
} from './sprites';
import { spriteEnumLabel, spriteErrorText } from './spriteWording';
import { Empty, Loading, Panel, TabBar, api, useLoad, useUrlParam, useUrlTab } from './primitives';
import { t } from '../i18n/admin';

type SpriteNotice = { kind: 'success' | 'error' | 'info'; text: string };
type SpriteDetailBundle = { sprite: SpriteDetail; logs: SpriteLogEntry[] };
type CreateDraft = {
  name: string; name_meaning: string; role: string; system_prompt_overlay: string;
  provider: string; model: string; palaces: string; workspace_path: string; authorized_participants: string;
};
type ChatPage = { messages: unknown; cursor: string | null; thinking?: boolean };

const EMPTY_CREATE: CreateDraft = {
  name: '', name_meaning: '', role: '', system_prompt_overlay: '', provider: '', model: '', palaces: '', workspace_path: '', authorized_participants: '',
};

const TAB_ITEMS: Array<{ id: SpriteTab; label: string; icon: typeof MessageSquare }> = [
  { id: 'chat', label: '直聊', icon: MessageSquare },
  { id: 'overview', label: '概览', icon: ShieldCheck },
  { id: 'memory', label: '记忆', icon: Brain },
  { id: 'tasks', label: '任务与闹钟', icon: ListTodo },
  { id: 'bubbles', label: '泡泡', icon: Bot },
  { id: 'logs', label: '日志', icon: FileText },
];

function splitList(value: string): string[] {
  return value.split(',').map(item => item.trim()).filter(Boolean);
}

function initialOf(name: string): string {
  const trimmed = name.trim();
  return trimmed ? Array.from(trimmed)[0]!.toUpperCase() : '?';
}

async function loadDetail(spriteId: string): Promise<SpriteDetailBundle> {
  const [detail, logs] = await Promise.all([
    api<{ sprite: SpriteDetail }>(spriteApiPath(spriteId)),
    api<{ entries: SpriteLogEntry[] }>(spriteApiPath(spriteId, 'logs?limit=100')),
  ]);
  return { sprite: detail.sprite, logs: logs.entries || [] };
}

function Notice({ notice }: { notice: SpriteNotice | null }) {
  if (!notice) return null;
  return <div className={`notice ${notice.kind}`} role={notice.kind === 'error' ? 'alert' : 'status'}>
    {notice.kind === 'error' && <TriangleAlert size={16} />}<span>{notice.text}</span>
  </div>;
}

export function SpritesPage() {
  const [query, setQuery] = useState('');
  const [creating, setCreating] = useState(false);
  const [selectedParam, selectSprite] = useUrlParam('sprite', SPRITE_ID_PATTERN);
  const [tab, selectTab] = useUrlTab<SpriteTab>('sprite_tab', SPRITE_TABS, SPRITE_DEFAULT_TAB);
  const [notice, setNotice] = useState<SpriteNotice | null>(null);
  const [createDraft, setCreateDraft] = useState<CreateDraft>(EMPTY_CREATE);
  const [createError, setCreateError] = useState('');
  const [creating2, setCreating2] = useState(false);
  const list = useLoad(() => api<{ sprites: SpriteListItem[] }>('/api/admin/sprites'), []);
  const items = useMemo(() => sortSprites(list.data?.sprites ?? []), [list.data]);
  // A sprite the URL names that no longer exists falls back to the first one.
  const selectedId = selectedParam && items.some(item => item.manifest.id === selectedParam)
    ? selectedParam
    : items[0]?.manifest.id ?? '';
  const detail = useLoad(() => (selectedId ? loadDetail(selectedId) : Promise.resolve(null)), [selectedId]);
  // While a new selection loads, the previous sprite's data is still in the hook; never show it under the new name.
  const bundle = detail.data && detail.data.sprite.manifest.id === selectedId ? detail.data : null;
  const normalizedQuery = query.trim().toLocaleLowerCase();
  const visible = items.filter(item => spriteMatchesQuery(item, normalizedQuery));

  useEffect(() => {
    if (!creating) return;
    setCreateDraft(EMPTY_CREATE);
    setCreateError('');
  }, [creating]);

  const createSprite = async (draft: CreateDraft) => {
    setCreateError('');
    if (!draft.name.trim() || !draft.role.trim()) {
      setCreateError(t('名字和一句话职责不能为空。'));
      return;
    }
    setCreating2(true);
    try {
      const result = await api<{ sprite: SpriteListItem }>('/api/admin/sprites', {
        method: 'POST',
        body: JSON.stringify({
          name: draft.name.trim(),
          ...(draft.name_meaning.trim() ? { name_meaning: draft.name_meaning.trim() } : {}),
          role: draft.role.trim(),
          ...(draft.system_prompt_overlay.trim() ? { system_prompt_overlay: draft.system_prompt_overlay.trim() } : {}),
          ...(draft.provider.trim() ? { provider: draft.provider.trim() } : {}),
          ...(draft.model.trim() ? { model: draft.model.trim() } : {}),
          palaces: splitList(draft.palaces),
          ...(draft.workspace_path.trim() ? { workspace_path: draft.workspace_path.trim() } : {}),
          authorized_participants: splitList(draft.authorized_participants),
        }),
      });
      setCreating(false);
      // The success stays until the next action, so it is not lost in the reload.
      setNotice({ kind: 'success', text: t('已创建精灵 {{name}}', { name: result.sprite.manifest.name }) });
      // Known to the directory at once, so the new sprite is selected before the list refetches.
      list.setData(current => (current ? { sprites: [...current.sprites, result.sprite] } : current));
      selectSprite(result.sprite.manifest.id);
      await list.reload();
    } catch (error) {
      setCreateError(spriteErrorText(error, t('创建精灵失败')));
    } finally {
      setCreating2(false);
    }
  };

  const refresh = async () => {
    await list.reload();
    if (selectedId) await detail.reload();
  };

  return <div className="page-stack">
    <Panel title="精灵目录" note="主线之外持续存在的生命体，各有自己的记忆、任务和提示词；休眠时不调用模型。" className="sprites-panel" action={<button className="ghost mini" disabled={list.loading} onClick={() => void refresh()}><RefreshCw size={14} />{t('重新读取')}</button>}>
      {list.error && <div className="notice error" role="alert"><TriangleAlert size={16} /><span>{list.error}</span></div>}
      <div className="people-workbench sprites-workbench">
        <aside className="people-directory">
          <div className="people-directory-tools">
            <div className="person-search"><Search size={15} aria-hidden="true" /><input type="search" aria-label={t('搜索精灵')} value={query} onChange={event => setQuery(event.target.value)} placeholder={t('搜索精灵')} />{query && <button type="button" className="person-search-clear" aria-label={t('清空搜索')} title={t('清空')} onClick={() => setQuery('')}><X size={14} /></button>}</div>
            <button type="button" className={`person-add-toggle${creating ? ' active' : ''}`} aria-expanded={creating} aria-controls="sprite-create-form" aria-label={t('新建精灵')} title={t('新建精灵')} onClick={() => setCreating(open => !open)}><Plus size={16} /></button>
          </div>
          <div className="people-directory-heading"><span>{normalizedQuery ? t('搜索结果') : t('精灵')}</span><b>{normalizedQuery ? `${visible.length}/${items.length}` : items.length}</b></div>
          {items.length === 0 ? <div className="person-directory-empty">{t('还没有精灵；可以直接创建，或由主线从泡泡升格。')}</div>
            : visible.length === 0 ? <div className="person-directory-empty searched"><Search size={18} /><span>{t('没有匹配的精灵')}</span></div>
            : <div className="person-list">{visible.map(item => {
              const status = spriteStatus(item);
              const selected = item.manifest.id === selectedId && !creating;
              return <button type="button" className={`person-row sprite-row${selected ? ' selected' : ''}`} aria-pressed={selected} onClick={() => { setCreating(false); selectSprite(item.manifest.id); }} key={item.manifest.id}>
                <i className={`sprite-status-dot ${status}`} title={t(spriteStatusLabel(status))} aria-label={t(spriteStatusLabel(status))} />
                <span className="person-list-copy"><b>{item.manifest.name}</b><small>{item.manifest.role || t('未填写职责')}</small></span>
              </button>;
            })}</div>}
        </aside>
        <section className="person-detail sprite-detail" aria-label={t('精灵详情')}>
          {creating
            ? <SpriteCreateForm busy={creating2} error={createError} draft={createDraft} onChange={setCreateDraft} onSubmit={draft => void createSprite(draft)} onCancel={() => setCreating(false)} />
            : !selectedId
              ? <div className="person-detail-empty"><Bot size={30} /><b>{t('还没有精灵')}</b><p>{t('点左上角的 + 新建一位；主线也能把一次泡泡的思考沉淀为精灵。')}</p></div>
              : !bundle
                ? <Loading error={detail.error} />
                : <SpriteDetailBody key={selectedId} bundle={bundle} notice={notice} setNotice={setNotice} tab={tab} selectTab={selectTab} onMutated={async () => { await list.reload(); await detail.reload(); }} />}
        </section>
      </div>
    </Panel>
  </div>;
}

function SpriteCreateForm({ busy, error, draft, onChange, onSubmit, onCancel }: { busy: boolean; error: string; draft: CreateDraft; onChange: (next: CreateDraft) => void; onSubmit: (draft: CreateDraft) => void; onCancel: () => void }) {
  const [advanced, setAdvanced] = useState(false);
  const set = (patch: Partial<CreateDraft>) => onChange({ ...draft, ...patch });
  return <form className="sprite-create" id="sprite-create-form" onSubmit={(event: FormEvent) => { event.preventDefault(); onSubmit(draft); }}>
    <header className="sprite-create-head"><p className="eyebrow">{t('新建精灵')}</p><h3>{t('给一个新的生命体取名')}</h3><p>{t('名字要像给真实的生命体取名一样郑重：唯一、有寓意，不与主线同名。')}</p></header>
    <div className="identity-form">
      <label className="field"><span>{t('名字')}</span><input autoFocus maxLength={32} required value={draft.name} onChange={event => set({ name: event.target.value })} placeholder={t('例如：Athena')} /><small>{t('1–32 个字符；不能与现有精灵或主线重名，也不能是地址。')}</small></label>
      <label className="field"><span>{t('名字的寓意')}</span><input maxLength={200} value={draft.name_meaning} onChange={event => set({ name_meaning: event.target.value })} placeholder={t('例如：智慧与守望')} /><small>{t('这个名字寄托了什么；会写进它的身份段。')}</small></label>
      <label className="field"><span>{t('职责')}</span><input maxLength={200} required value={draft.role} onChange={event => set({ role: event.target.value })} placeholder={t('例如：维护项目的长期资料')} /><small>{t('一句话说明它负责什么。')}</small></label>
    </div>
    <button type="button" className="ghost mini sprite-create-toggle" aria-expanded={advanced} onClick={() => setAdvanced(open => !open)}><SlidersHorizontal size={14} />{t(advanced ? '收起更多设置' : '更多设置')}</button>
    {advanced && <div className="sprite-create-advanced">
      <label className="field"><span>{t('专属定位与边界')}</span><textarea value={draft.system_prompt_overlay} onChange={event => set({ system_prompt_overlay: event.target.value })} placeholder={t('可选：工作风格、汇报方式与行为边界')} /></label>
      <div className="field-grid">
        <label className="field"><span>{t('Provider')}</span><input value={draft.provider} onChange={event => set({ provider: event.target.value })} placeholder={t('留空继承主线')} /></label>
        <label className="field"><span>{t('模型')}</span><input value={draft.model} onChange={event => set({ model: event.target.value })} placeholder={t('留空继承主线')} /></label>
      </div>
      <label className="field"><span>{t('认领宫殿')}</span><input value={draft.palaces} onChange={event => set({ palaces: event.target.value })} placeholder={t('逗号分隔，例如 ocean, records')} /></label>
      <label className="field"><span>{t('工作目录')}</span><input value={draft.workspace_path} onChange={event => set({ workspace_path: event.target.value })} placeholder={t('留空使用当前工作区')} /></label>
      <label className="field"><span>{t('外部通信白名单')}</span><input value={draft.authorized_participants} onChange={event => set({ authorized_participants: event.target.value })} placeholder={t('逗号分隔；之后可单独授权')} /></label>
    </div>}
    {error && <div className="notice error" role="alert"><TriangleAlert size={16} /><span>{error}</span></div>}
    <div className="panel-actions"><button type="button" className="ghost" onClick={onCancel}>{t('取消')}</button><button type="submit" className="primary" disabled={busy}><Plus size={15} />{t(busy ? '创建中…' : '创建精灵')}</button></div>
  </form>;
}

type DetailProps = {
  bundle: SpriteDetailBundle;
  notice: SpriteNotice | null;
  setNotice: (notice: SpriteNotice | null) => void;
  tab: SpriteTab;
  selectTab: (next: SpriteTab) => void;
  onMutated: () => Promise<void>;
};

function SpriteDetailBody({ bundle, notice, setNotice, tab, selectTab, onMutated }: DetailProps) {
  const { sprite } = bundle;
  const [lifecycleBusy, setLifecycleBusy] = useState(false);
  const status = spriteStatus(sprite);
  const manifest = sprite.manifest;
  const archived = status === 'archived';
  const setLifecycle = async (action: 'archive' | 'unarchive') => {
    if (action === 'archive' && !window.confirm(t('归档精灵 {{name}}？它的运行态会释放，接手的会话交还主线，直聊历史保留。', { name: manifest.name }))) return;
    setLifecycleBusy(true);
    setNotice(null);
    try {
      await api(spriteApiPath(manifest.id, action), { method: 'POST' });
      setNotice({ kind: 'success', text: t(action === 'archive' ? '精灵已归档' : '精灵已唤醒') });
      await onMutated();
    } catch (error) {
      setNotice({ kind: 'error', text: spriteErrorText(error, t('操作失败')) });
    } finally {
      setLifecycleBusy(false);
    }
  };
  return <>
    <header className="person-profile-head sprite-detail-head">
      <span className={`person-avatar large sprite-avatar ${status}`} aria-hidden="true">{initialOf(manifest.name)}</span>
      <div className="person-identity-copy">
        <div className="person-name-display"><h3>{manifest.name}</h3><span className={`sprite-status-pill ${status}`}><i className={`sprite-status-dot ${status}`} aria-hidden="true" />{t(spriteStatusLabel(status))}</span></div>
        <p className="sprite-detail-role">{manifest.role || t('未填写职责')}</p>
        <small className="sprite-detail-meta">{spriteModelLabel(sprite)} · {t('活跃泡泡 {{count}}', { count: sprite.runtime.active_bubbles })} · {t('直聊 {{count}} 条', { count: sprite.runtime.direct_message_count })}</small>
      </div>
      <div className="row-actions">
        <a className="ghost mini" href={`?section=identity&subject=${encodeURIComponent(manifest.id)}`} title={t('身份与提示词')}><Fingerprint size={14} />{t('设置')}</a>
        {archived
          ? <button type="button" className="primary mini" disabled={lifecycleBusy} onClick={() => void setLifecycle('unarchive')}><ArchiveRestore size={14} />{t('唤醒')}</button>
          : <button type="button" className="danger-outline mini" disabled={lifecycleBusy} onClick={() => void setLifecycle('archive')}><Archive size={14} />{t('归档')}</button>}
      </div>
    </header>
    <Notice notice={notice} />
    <TabBar className="sprite-tabs" label={t('精灵视图')} value={tab} onChange={selectTab} items={TAB_ITEMS} />
    {tab === 'chat' && <SpriteChat sprite={sprite} setNotice={setNotice} onSent={onMutated} />}
    {tab === 'overview' && <SpriteOverview key={`${manifest.id}-${manifest.authorized_participants.length}-${manifest.bound_participants.length}`} sprite={sprite} archived={archived} setNotice={setNotice} onMutated={onMutated} />}
    {tab === 'memory' && <SpriteMemory sprite={sprite} />}
    {tab === 'tasks' && <SpriteTasks sprite={sprite} />}
    {tab === 'bubbles' && <SpriteBubbles sprite={sprite} />}
    {tab === 'logs' && <SpriteLogs logs={bundle.logs} />}
  </>;
}

function SpriteChat({ sprite, setNotice, onSent }: { sprite: SpriteDetail; setNotice: (notice: SpriteNotice | null) => void; onSent: () => Promise<void> }) {
  const manifest = sprite.manifest;
  const canSend = spriteChatCanSend(spriteStatus(sprite));
  const [messages, setMessages] = useState<SpriteDirectChatMessage[]>([]);
  const [thinking, setThinking] = useState(false);
  const [chatError, setChatError] = useState('');
  const [sending, setSending] = useState(false);
  const [draft, setDraft] = useState('');
  const logRef = useRef<HTMLDivElement | null>(null);
  const stick = useRef(true);
  const scrollToEnd = () => {
    const node = logRef.current;
    if (node && stick.current) node.scrollTop = node.scrollHeight;
  };
  // Newest direct turns only: each poll asks for what follows the last message held.
  useEffect(() => {
    let disposed = false;
    let timer = 0;
    let cursor: string | null = null;
    setMessages([]);
    setChatError('');
    const poll = async () => {
      const after = cursor ? `&after=${encodeURIComponent(cursor)}` : '';
      try {
        const page = await api<ChatPage>(spriteApiPath(manifest.id, `messages?limit=200${after}`));
        if (disposed) return;
        const incoming = normalizeDirectChatMessages(page.messages);
        if (page.cursor) cursor = page.cursor;
        else if (incoming.length > 0) cursor = incoming[incoming.length - 1]!.id;
        setMessages(current => (incoming.length > 0 ? mergeDirectChatMessages(current, incoming) : current));
        setThinking(Boolean(page.thinking));
        setChatError('');
      } catch (error) {
        if (!disposed) setChatError(spriteErrorText(error, t('直聊记录加载失败')));
      }
    };
    // The first read is immediate, so the history is there even in a tab opened in the background;
    // the ones that follow ask only for what is new.
    const tick = async () => {
      await poll();
      if (!disposed) timer = window.setTimeout(() => void tick(), CHAT_POLL_MS);
    };
    void tick();
    return () => { disposed = true; window.clearTimeout(timer); };
  }, [manifest.id]);
  useEffect(() => { scrollToEnd(); }, [messages]);
  const onScroll = () => {
    const node = logRef.current;
    if (node) stick.current = node.scrollHeight - node.scrollTop - node.clientHeight < 24;
  };
  const send = async () => {
    const content = draft.trim();
    if (!content || !canSend || sending) return;
    setSending(true);
    setChatError('');
    setNotice(null);
    try {
      const result = await api<{ message: SpriteDirectChatMessage; messages?: unknown }>(spriteApiPath(manifest.id, 'messages'), { method: 'POST', body: JSON.stringify({ content }) });
      const incoming = result.messages ? normalizeDirectChatMessages(result.messages) : [result.message];
      stick.current = true;
      setMessages(current => mergeDirectChatMessages(current, incoming));
      setDraft('');
      // The sprite has the message now; the next poll reports whether it is thinking.
      void onSent();
    } catch (error) {
      setChatError(spriteErrorText(error, t('消息发送失败')));
    } finally {
      setSending(false);
    }
  };
  const showThinking = canSend && spriteChatThinking(messages, thinking);
  return <div className="sprite-chat">
    <div className="sprite-chat-log" ref={logRef} onScroll={onScroll} role="log" aria-label={t('与 {{name}} 的直聊', { name: manifest.name })}>
      {messages.length === 0 && !showThinking
        ? <div className="empty"><MessageSquare size={22} /><p>{t('还没有本机直聊记录。')}</p></div>
        : messages.map(message => <article className={`sprite-chat-message ${message.role}`} key={message.id}>
          <header><b>{message.role === 'caretaker' ? t('照看者') : manifest.name}</b><small>{message.timestamp ? formatDateTime(message.timestamp) : ''}</small></header>
          <p>{message.content}</p>
          {message.attachments.length > 0 && <small className="sprite-chat-attachments">{message.attachments.map(attachment => attachment.filename).join(' · ')}</small>}
        </article>)}
      {showThinking && <div className="sprite-chat-thinking" role="status"><span className="state-pulse" aria-hidden="true"><i /><i /><i /></span><span>{t('{{name}} 正在思考…', { name: manifest.name })}</span></div>}
    </div>
    <form className="sprite-chat-compose" onSubmit={(event: FormEvent) => { event.preventDefault(); void send(); }}>
      <textarea aria-label={t('发给 {{name}} 的消息', { name: manifest.name })} rows={3} value={draft} disabled={!canSend || sending} onChange={event => setDraft(event.target.value)}
        onKeyDown={event => { if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); void send(); } }}
        placeholder={canSend ? t('直接和它说话；消息会唤醒休眠中的精灵。Enter 发送，Shift+Enter 换行。') : t('已归档的精灵不能接收新消息；请先唤醒。')} />
      <button type="submit" className="primary" disabled={!canSend || sending || !draft.trim()}><Send size={15} />{t(sending ? '发送中…' : '发送')}</button>
    </form>
    <Notice notice={chatError ? { kind: 'error', text: chatError } : null} />
  </div>;
}

function SpriteOverview({ sprite, archived, setNotice, onMutated }: { sprite: SpriteDetail; archived: boolean; setNotice: (notice: SpriteNotice | null) => void; onMutated: () => Promise<void> }) {
  const manifest = sprite.manifest;
  const [authorizeDraft, setAuthorizeDraft] = useState('');
  const [authorizeBusy, setAuthorizeBusy] = useState(false);
  const [revokePending, setRevokePending] = useState<string | null>(null);
  const [transferDraft, setTransferDraft] = useState({ participant_id: '', conversation_id: '', handover_note: '' });
  const [transferBusy, setTransferBusy] = useState(false);
  const [releaseBusy, setReleaseBusy] = useState<string | null>(null);
  const [actionError, setActionError] = useState('');
  const grant = async (event: FormEvent) => {
    event.preventDefault();
    const participant = spriteParticipantGrant(authorizeDraft);
    if (!participant) {
      setActionError(t('请输入有效的通信对象；宿主控制通道不能授权。'));
      return;
    }
    setAuthorizeBusy(true);
    setActionError('');
    try {
      await api(spriteApiPath(manifest.id, 'authorize'), { method: 'POST', body: JSON.stringify({ action: 'grant', participant_id: participant }) });
      setAuthorizeDraft('');
      setRevokePending(null);
      setNotice({ kind: 'success', text: t('已授予外部通信权限：{{participant}}', { participant }) });
      await onMutated();
    } catch (error) {
      setActionError(spriteErrorText(error, t('授权失败')));
    } finally {
      setAuthorizeBusy(false);
    }
  };
  const revoke = async (participant: string) => {
    setAuthorizeBusy(true);
    setActionError('');
    try {
      await api(spriteApiPath(manifest.id, 'authorize'), { method: 'POST', body: JSON.stringify({ action: 'revoke', participant_id: participant }) });
      setRevokePending(null);
      setNotice({ kind: 'success', text: t('已撤销外部通信权限：{{participant}}', { participant }) });
      await onMutated();
    } catch (error) {
      setActionError(spriteErrorText(error, t('授权失败')));
    } finally {
      setAuthorizeBusy(false);
    }
  };
  const transfer = async (event: FormEvent) => {
    event.preventDefault();
    const participant = transferDraft.participant_id.trim();
    if (!participant) {
      setActionError(t('请提供要转交的通信对象。'));
      return;
    }
    setTransferBusy(true);
    setActionError('');
    try {
      await api(spriteApiPath(manifest.id, 'transfer'), {
        method: 'POST',
        body: JSON.stringify({
          participant_id: participant,
          ...(transferDraft.conversation_id.trim() ? { conversation_id: transferDraft.conversation_id.trim() } : {}),
          ...(transferDraft.handover_note.trim() ? { handover_note: transferDraft.handover_note.trim() } : {}),
        }),
      });
      setTransferDraft({ participant_id: '', conversation_id: '', handover_note: '' });
      setNotice({ kind: 'success', text: t('已把 {{participant}} 的会话交给 {{name}}', { participant, name: manifest.name }) });
      await onMutated();
    } catch (error) {
      setActionError(spriteErrorText(error, t('转交失败')));
    } finally {
      setTransferBusy(false);
    }
  };
  const release = async (binding: SpriteManifest['bound_participants'][number]) => {
    setReleaseBusy(binding.participant_id);
    setActionError('');
    try {
      await api(spriteApiPath(manifest.id, 'release'), { method: 'POST', body: JSON.stringify({ participant_id: binding.participant_id, ...(binding.conversation_id ? { conversation_id: binding.conversation_id } : {}) }) });
      setNotice({ kind: 'success', text: t('已收回 {{participant}} 的会话', { participant: binding.participant_id }) });
      await onMutated();
    } catch (error) {
      setActionError(spriteErrorText(error, t('交还失败')));
    } finally {
      setReleaseBusy(null);
    }
  };
  return <div className="sprite-overview">
    <dl className="sprite-facts">
      <div><dt>{t('精灵 ID')}</dt><dd><code>{manifest.id}</code></dd></div>
      <div><dt>{t('模型')}</dt><dd>{spriteModelLabel(sprite)}</dd></div>
      <div><dt>{t('名字的寓意')}</dt><dd>{manifest.name_meaning || t('未填写')}</dd></div>
      <div><dt>{t('认领宫殿')}</dt><dd>{manifest.palaces.length ? manifest.palaces.join(', ') : t('未认领')}</dd></div>
      <div><dt>{t('工作区')}</dt><dd><code>{manifest.workspace_path}</code></dd></div>
      <div><dt>{t('升格来源')}</dt><dd>{manifest.promoted_from_bubble_id ? <code>{manifest.promoted_from_bubble_id}</code> : t('直接创建')}</dd></div>
      <div><dt>{t('创建时间')}</dt><dd>{manifest.created_at ? formatDateTime(manifest.created_at) : '—'}</dd></div>
      <div><dt>{t('空闲唤醒')}</dt><dd>{manifest.allow_tick ? t('跟随主线 tick') : t('仅显式事件或闹钟')}</dd></div>
      <div><dt>{t('周期潜意识')}</dt><dd>{manifest.enable_periodic_subconscious ? t('已开启') : t('仅压缩前总结')}</dd></div>
      <div><dt>{t('提示词模板')}</dt><dd>{manifest.prompt_template.trim() ? t('自定义') : t('默认布局')}</dd></div>
    </dl>
    <a className="ghost mini sprite-settings-link" href={`?section=identity&subject=${encodeURIComponent(manifest.id)}`}><Fingerprint size={14} />{t('编辑身份与提示词')}</a>
    {manifest.system_prompt_overlay && <div className="sprite-overlay"><b>{t('专属定位与边界')}</b><pre>{manifest.system_prompt_overlay}</pre></div>}
    <section className="sprite-section">
      <header><ShieldCheck size={15} /><b>{t('外部通信授权')}</b><small>{t('本机直聊不受此列表限制；外部 IM 出站始终署名精灵。')}</small></header>
      <form className="sprite-authorize-form" onSubmit={event => void grant(event)}>
        <input aria-label={t('通信对象')} value={authorizeDraft} onChange={event => setAuthorizeDraft(event.target.value)} placeholder={t('例如 wecom:group:proj1')} />
        <button type="submit" className="ghost" disabled={authorizeBusy || !authorizeDraft.trim()}>{t('授予')}</button>
      </form>
      <div className="sprite-authorize-list">
        {manifest.authorized_participants.length === 0 && <span className="sprite-muted">{t('仅允许主线转达；没有直接外发对象。')}</span>}
        {manifest.authorized_participants.map(participant => (revokePending === participant
          ? <span className="sprite-chip pending" key={participant}><span>{participant}</span><button type="button" className="danger-outline mini" disabled={authorizeBusy} onClick={() => void revoke(participant)}>{t('确认撤销')}</button><button type="button" className="ghost mini" aria-label={t('取消撤销 {{participant}}', { participant })} onClick={() => setRevokePending(null)}><X size={12} /></button></span>
          : <button type="button" className="sprite-chip" title={t('撤销授权 {{participant}}', { participant })} aria-label={t('撤销授权 {{participant}}', { participant })} disabled={authorizeBusy} onClick={() => setRevokePending(participant)} key={participant}>{participant} ×</button>))}
      </div>
    </section>
    <section className="sprite-section">
      <header><MessagesSquare size={15} /><b>{t('接手的会话')}</b><small>{t('这些通信对象的对话由 {{name}} 直接回复；交还后回到主线。', { name: manifest.name })}</small></header>
      {manifest.bound_participants.length === 0
        ? <span className="sprite-muted">{t('还没有接手任何会话。')}</span>
        : <div className="record-list">{manifest.bound_participants.map(binding => <article className="record" key={`${binding.participant_id}|${binding.conversation_id ?? ''}`}>
          <div className="record-main"><b>{binding.participant_id}</b><small>{binding.conversation_id ? `${t('会话')} ${binding.conversation_id} · ` : ''}{t('接手于 {{time}}', { time: formatDateTime(binding.bound_at) })}</small></div>
          <button type="button" className="ghost mini" disabled={releaseBusy !== null} onClick={() => void release(binding)}>{releaseBusy === binding.participant_id ? t('交还中…') : t('交还')}</button>
        </article>)}</div>}
      <form className="sprite-transfer-form" onSubmit={event => void transfer(event)}>
        <input aria-label={t('通信对象')} value={transferDraft.participant_id} onChange={event => setTransferDraft({ ...transferDraft, participant_id: event.target.value })} placeholder={t('通信对象，例如 wecom:group:proj1')} />
        <input aria-label={t('会话 ID（可选）')} value={transferDraft.conversation_id} onChange={event => setTransferDraft({ ...transferDraft, conversation_id: event.target.value })} placeholder={t('会话 ID（可选）')} />
        <input aria-label={t('转交说明（可选）')} value={transferDraft.handover_note} onChange={event => setTransferDraft({ ...transferDraft, handover_note: event.target.value })} placeholder={t('转交说明（可选）：对方当前在问什么')} />
        <button type="submit" className="ghost" disabled={archived || transferBusy || !transferDraft.participant_id.trim()}>{t(transferBusy ? '转交中…' : '转交给它')}</button>
      </form>
      {archived && <div className="notice amber"><TriangleAlert size={16} /><span>{t('精灵已归档，不能接手会话；请先唤醒它。')}</span></div>}
    </section>
    <Notice notice={actionError ? { kind: 'error', text: actionError } : null} />
  </div>;
}

function SpriteMemory({ sprite }: { sprite: SpriteDetail }) {
  return <div className="sprite-memory">
    <div className="sprite-stats">
      <article><span>{t('短期消息')}</span><b>{sprite.short_term.message_count}</b></article>
      <article><span>{t('记忆树节点')}</span><b>{sprite.short_term.tree_nodes}</b></article>
      <article><span>{t('估算 token')}</span><b>{sprite.short_term.token_estimate}</b></article>
      <article><span>{t('运行轮次')}</span><b>{sprite.runtime.cycle_count}</b></article>
      <article><span>{t('任务')}</span><b>{sprite.runtime.task_count}</b></article>
      <article><span>{t('闹钟')}</span><b>{sprite.runtime.alarm_count}</b></article>
    </div>
    <h3>{t('最近短期消息')}</h3>
    <div className="sprite-message-list">
      {sprite.short_term.recent_messages.length === 0 ? <div className="empty"><Brain size={22} /><p>{t('这位精灵还没有短期记忆。')}</p></div>
        : [...sprite.short_term.recent_messages].reverse().map((message, index) => <article className="sprite-message" key={`${message.timestamp || ''}-${message.index ?? index}`}>
          <header><b>{spriteEnumLabel(SPRITE_MESSAGE_ROLE_LABEL, message.role)}</b><small>{message.timestamp ? formatDateTime(message.timestamp) : ''}{message.source ? ` · ${message.source}` : ''}</small></header>
          <p>{spriteMessageText(message.content)}</p>
        </article>)}
    </div>
  </div>;
}

function SpriteTasks({ sprite }: { sprite: SpriteDetail }) {
  return <div className="sprite-tasks">
    <h3>{t('任务板')}</h3>
    {sprite.tasks.length === 0 ? <div className="empty"><ListTodo size={22} /><p>{t('这位精灵还没有任务。')}</p></div>
      : <div className="record-list">{sprite.tasks.map(task => <article className={`record task-record ${task.status}`} key={task.id}>
        <div className="record-main"><span className={`status-pill ${task.status}`}>{spriteEnumLabel(SPRITE_TASK_STATUS_LABEL, task.status)}</span><b>{task.description}</b>{task.details && <p className="record-details">{task.details}</p>}<small>{task.updated_at ? formatDateTime(task.updated_at) : ''} · {task.id}</small></div>
      </article>)}</div>}
    <h3>{t('闹钟')}</h3>
    {sprite.alarms.length === 0 ? <div className="empty"><ListTodo size={22} /><p>{t('这位精灵还没有待触发闹钟。')}</p></div>
      : <div className="record-list">{sprite.alarms.map(alarm => <article className="record" key={alarm.id}>
        <div className="record-main"><b>{alarm.message || t('未记录事项')}</b><small>{alarm.fire_at || alarm.trigger_at ? formatDateTime(String(alarm.fire_at || alarm.trigger_at)) : ''} · {alarm.id}</small></div>
      </article>)}</div>}
  </div>;
}

function SpriteBubbles({ sprite }: { sprite: SpriteDetail }) {
  return <div className="sprite-bubbles">
    <h3>{t('由这位精灵派生的泡泡')}</h3>
    {sprite.bubbles.length === 0 ? <div className="empty"><Bot size={22} /><p>{t('还没有派生泡泡。')}</p></div>
      : <div className="record-list">{sprite.bubbles.map(bubble => {
        const id = String(bubble['id'] || '');
        const status = String(bubble['status'] || '');
        return <article className={`record task-record ${status}`} key={id}>
          <div className="record-main"><span className={`status-pill ${status}`}>{spriteEnumLabel(SPRITE_BUBBLE_STATUS_LABEL, status)}</span><b>{String(bubble['goal'] || t('未记录目标'))}</b><small>{id}{bubble['created_at'] ? ` · ${formatDateTime(String(bubble['created_at']))}` : ''}</small></div>
        </article>;
      })}</div>}
  </div>;
}

function SpriteLogs({ logs }: { logs: SpriteLogEntry[] }) {
  return <div className="sprite-logs">
    <h3>{t('近期交互日志')}</h3>
    {logs.length === 0 ? <div className="empty"><FileText size={22} /><p>{t('还没有交互日志。')}</p></div>
      : <div className="sprite-log-list">{logs.map((entry, index) => <article className="sprite-log" key={`${entry.seq ?? 'log'}-${index}`}>
        <header><b>{spriteEnumLabel(SPRITE_LOG_TYPE_LABEL, entry.type)}</b><small>{entry.ts ? formatDateTime(entry.ts) : ''}{entry.seq !== null && entry.seq !== undefined ? ` · #${entry.seq}` : ''}</small></header>
        <p>{entry.preview || '—'}</p>
      </article>)}</div>}
  </div>;
}
