/**
 * Direct chat panel for one sprite. Uses a modern message bubble stream,
 * stick-to-bottom scrolling with a jump button, a pulsing thinking indicator,
 * and an auto-growing frameless composer styled with the admin design tokens.
 */
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ArrowDown, Paperclip, SendHorizontal, Sparkles, TriangleAlert } from 'lucide-react';
import { api } from './primitives';
import {
  CHAT_POLL_MS,
  mergeDirectChatMessages,
  normalizeDirectChatMessages,
  spriteApiPath,
  spriteChatCanSend,
  spriteChatCursor,
  spriteChatThinking,
  type SpriteDetail,
  type SpriteDirectChatMessage,
} from './sprites';
import { spriteErrorText } from './spriteWording';
import { formatDateTime } from '../lib/dateTime';
import { t } from '../i18n/admin';

type DirectChatPageResponse = {
  messages: unknown;
  total: number;
  cursor: string | null;
  thinking: boolean;
};

const COMPOSER_MAX_HEIGHT = 136;

export function SpriteChatPanel({ detail, onSent }: { detail: SpriteDetail; onSent: () => Promise<void> }) {
  const { manifest } = detail;
  const archived = manifest.status === 'archived';
  const [messages, setMessages] = useState<SpriteDirectChatMessage[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [runtimeThinking, setRuntimeThinking] = useState(Boolean(detail.runtime.thinking));
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState('');
  const [awayFromBottom, setAwayFromBottom] = useState(false);
  const listRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const stickRef = useRef(true);
  const cursorRef = useRef<string | null>(null);

  useEffect(() => { setRuntimeThinking(Boolean(detail.runtime.thinking)); }, [detail.runtime.thinking]);

  useEffect(() => {
    let active = true;
    cursorRef.current = null;
    stickRef.current = true;
    setAwayFromBottom(false);
    setMessages([]);
    setLoaded(false);
    setLoadError('');
    setSendError('');

    const poll = async (initial: boolean) => {
      try {
        const after = initial ? null : cursorRef.current;
        const query = after ? `?limit=200&after=${encodeURIComponent(after)}` : '?limit=200';
        const page = await api<DirectChatPageResponse>(spriteApiPath(manifest.id, 'messages') + query);
        if (!active) return;
        const incoming = normalizeDirectChatMessages(page.messages);
        if (initial) {
          setMessages(incoming);
          cursorRef.current = page.cursor ?? spriteChatCursor(incoming);
          setLoaded(true);
        } else if (incoming.length > 0) {
          setMessages(prev => {
            const merged = mergeDirectChatMessages(prev, incoming);
            cursorRef.current = page.cursor ?? spriteChatCursor(merged);
            return merged;
          });
        } else if (page.cursor) {
          cursorRef.current = page.cursor;
        }
        setRuntimeThinking(Boolean(page.thinking));
        setLoadError('');
      } catch (error) {
        if (!active) return;
        if (initial) {
          setLoadError(spriteErrorText(error, t('直聊记录加载失败')));
          setLoaded(true);
        }
      }
    };

    void poll(true);
    const timer = window.setInterval(() => {
      if (!active) return;
      void poll(false);
    }, CHAT_POLL_MS);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [manifest.id]);

  const thinking = !archived && spriteChatThinking(messages, runtimeThinking);

  useEffect(() => {
    const node = listRef.current;
    if (!node) return;
    if (stickRef.current) {
      node.scrollTop = node.scrollHeight;
      setAwayFromBottom(false);
    }
  }, [messages, thinking, loaded]);

  useLayoutEffect(() => {
    const input = textareaRef.current;
    if (!input) return;
    input.style.height = 'auto';
    input.style.height = `${Math.min(COMPOSER_MAX_HEIGHT, Math.max(24, input.scrollHeight))}px`;
  }, [draft]);

  const handleScroll = () => {
    const node = listRef.current;
    if (!node) return;
    const distance = node.scrollHeight - node.scrollTop - node.clientHeight;
    const pinned = distance < 36;
    stickRef.current = pinned;
    setAwayFromBottom(!pinned && node.scrollHeight > node.clientHeight + 80);
  };

  const scrollToBottom = () => {
    const node = listRef.current;
    if (!node) return;
    stickRef.current = true;
    setAwayFromBottom(false);
    node.scrollTo({ top: node.scrollHeight, behavior: 'smooth' });
  };

  const canSend = !sending && spriteChatCanSend(manifest.status) && draft.trim().length > 0;
  const send = async () => {
    if (!canSend) return;
    const text = draft.trim();
    setSending(true);
    setSendError('');
    stickRef.current = true;
    try {
      const response = await api<{ message: SpriteDirectChatMessage; messages: unknown }>(
        spriteApiPath(manifest.id, 'messages'),
        { method: 'POST', body: JSON.stringify({ content: text }) },
      );
      const next = normalizeDirectChatMessages(response.messages);
      setMessages(prev => {
        const merged = mergeDirectChatMessages(prev, next);
        cursorRef.current = spriteChatCursor(merged);
        return merged;
      });
      setDraft('');
      setRuntimeThinking(true);
      void onSent();
      requestAnimationFrame(() => textareaRef.current?.focus());
    } catch (error) {
      setSendError(spriteErrorText(error, t('消息发送失败')));
    } finally {
      setSending(false);
    }
  };

  const spriteInitial = (manifest.name || '?').trim().slice(0, 1).toUpperCase();

  return <section className="sprite-chat-panel">
    <div className="sprite-chat-stage">
      <div className="sprite-chat-log" ref={listRef} onScroll={handleScroll} role="log" aria-live="polite" aria-label={t('与 {{name}} 的直聊记录', { name: manifest.name })}>
        {loadError && <div className="notice error" role="alert"><TriangleAlert size={15} /><span>{loadError}</span></div>}
        {!loaded && !loadError && <div className="sprite-chat-placeholder">{t('正在读取直聊记录…')}</div>}
        {loaded && messages.length === 0 && !loadError && (
          <div className="sprite-chat-welcome">
            <span className="sprite-chat-welcome-mark" aria-hidden="true"><Sparkles size={18} /></span>
            <b>{t('和 {{name}} 直接对话', { name: manifest.name })}</b>
            <p>{t('这是留在本地控制台里的专属直聊通道；发送消息会立即唤醒休眠中的精灵，不会转发到外部 IM。')}</p>
          </div>
        )}
        {messages.map(message => {
          const isMine = message.role === 'caretaker';
          return <article className={`sprite-chat-turn ${isMine ? 'mine' : 'theirs'}`} key={message.id}>
            {!isMine && <span className="sprite-chat-badge" aria-hidden="true">{spriteInitial}</span>}
            <div className="sprite-chat-bubble-wrap">
              <header className="sprite-chat-meta">
                <b>{isMine ? t('我') : manifest.name}</b>
                <time>{formatDateTime(message.timestamp)}</time>
              </header>
              <div className="sprite-chat-bubble">
                <p>{message.content}</p>
                {message.attachments?.length > 0 && (
                  <div className="sprite-chat-attachments">
                    {message.attachments.map((file, idx) => (
                      <span className="sprite-chat-attachment" key={`${file.filename}-${idx}`}>
                        <Paperclip size={12} />{file.filename}
                      </span>
                    ))}
                  </div>
                )}
              </div>
            </div>
          </article>;
        })}
        {thinking && (
          <article className="sprite-chat-turn theirs thinking" aria-live="polite">
            <span className="sprite-chat-badge" aria-hidden="true">{spriteInitial}</span>
            <div className="sprite-chat-bubble-wrap">
              <div className="sprite-chat-bubble sprite-chat-thinking-bubble">
                <span className="sprite-thinking-dots" aria-hidden="true"><i /><i /><i /></span>
                <span>{t('{{name}} 正在思考…', { name: manifest.name })}</span>
              </div>
            </div>
          </article>
        )}
      </div>
      {awayFromBottom && (
        <button type="button" className="sprite-chat-jump" onClick={scrollToBottom}>
          <ArrowDown size={13} />{t('回到底部')}
        </button>
      )}
    </div>

    {sendError && <div className="notice error" role="alert"><TriangleAlert size={15} /><span>{sendError}</span></div>}

    <form className={`sprite-composer ${archived ? 'disabled' : ''}`} onSubmit={event => { event.preventDefault(); void send(); }}>
      <textarea
        ref={textareaRef}
        rows={1}
        value={draft}
        disabled={archived || sending}
        aria-label={t('发给 {{name}} 的消息', { name: manifest.name })}
        placeholder={archived ? t('精灵已归档；唤醒后可继续直聊。') : t('给 {{name}} 发一条消息…', { name: manifest.name })}
        onChange={event => { setDraft(event.target.value); if (sendError) setSendError(''); }}
        onKeyDown={event => {
          const native = event.nativeEvent as KeyboardEvent;
          if (event.key === 'Enter' && !event.shiftKey && !native.isComposing && native.keyCode !== 229) {
            event.preventDefault();
            void send();
          }
        }}
      />
      <div className="sprite-composer-bar">
        <span className="sprite-composer-hint">
          {archived ? t('已归档 · 只读') : t('Enter 发送 · Shift+Enter 换行')}
        </span>
        <button type="submit" className="sprite-send-btn" disabled={!canSend} aria-label={t('发送')}>
          <SendHorizontal size={15} />
          <span>{sending ? t('发送中…') : t('发送')}</span>
        </button>
      </div>
    </form>
  </section>;
}
