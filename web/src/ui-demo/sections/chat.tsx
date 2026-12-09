import { useState, type FormEvent, type KeyboardEvent } from 'react';
import { Send } from 'lucide-react';
import {
  AttachmentItem,
  AttachmentStrip,
  ChatComposer,
  ChatMessageText,
  MessageBubble,
} from '@coworker/ui/patterns';
import { useText } from '../text';
import { Demo } from '../ui';

type ChatEntry = { id: number; author: string; text: string; file?: string };

export function ChatSection() {
  const text = useText();
  const [entries, setEntries] = useState<ChatEntry[]>([
    { id: 1, author: text('搭档', 'Counterpart'), text: text('周报草稿已经整理好了。', 'The weekly report draft is ready.') },
    { id: 2, author: text('我', 'Me'), text: text('收到，我把数据页补上。', 'Got it — I will add the data page.'), file: 'usage.csv' },
  ]);
  const [draft, setDraft] = useState('');

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const message = draft.trim();
    if (!message) return;
    setEntries((current) => [...current, { id: current.length + 1, author: text('我', 'Me'), text: message }]);
    setDraft('');
  }

  function composeKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      event.currentTarget.form?.requestSubmit();
    }
  }

  return (
    <Demo
      title={['对话组合', 'Chat composition']}
      caption={[
        '草稿、发送重试与已读状态由页面管理；Enter 发送、Shift+Enter 换行，组合态输入不触发发送。',
        'Drafts, retries and read states stay with the page; Enter sends, Shift+Enter breaks a line, and IME composition never sends.',
      ]}
      flow="col"
    >
      <div className="demo-chat-log">
        {entries.map((entry) => (
          <MessageBubble
            key={entry.id}
            className={entry.author === text('我', 'Me') ? 'demo-bubble-mine' : 'demo-bubble'}
            header={<bdi>{entry.author}</bdi>}
            text={entry.text}
            attachments={
              entry.file ? (
                <AttachmentStrip layout="grid">
                  <AttachmentItem>
                    <strong>{entry.file}</strong>
                    <span className="demo-caption">CSV · 4.2 KB</span>
                  </AttachmentItem>
                </AttachmentStrip>
              ) : undefined
            }
          />
        ))}
      </div>
      <ChatComposer
        className="demo-composer"
        onSubmit={submit}
        label={
          <label className="sr-only" htmlFor="demo-chat-input">
            {text('发送给搭档的消息', 'Message to the counterpart')}
          </label>
        }
        input={{
          id: 'demo-chat-input',
          value: draft,
          onChange: (event) => setDraft(event.target.value),
          onKeyDown: composeKeyDown,
          placeholder: text('输入消息，Enter 发送', 'Type a message; Enter sends'),
          rows: 2,
        }}
        send={{
          disabled: !draft.trim(),
          children: (
            <>
              <span>{text('发送', 'Send')}</span>
              <Send size={15} aria-hidden="true" />
            </>
          ),
        }}
      />
      <p className="demo-caption">
        <ChatMessageText as="span">{text('ChatMessageText 处理双向文本方向。', 'ChatMessageText handles bidirectional text.')}</ChatMessageText>
      </p>
    </Demo>
  );
}
