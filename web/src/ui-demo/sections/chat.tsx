import { useState, type FormEvent, type KeyboardEvent } from 'react';
import { Paperclip, Send } from 'lucide-react';
import {
  AttachmentChip,
  AttachmentPicker,
  AttachmentStrip,
  ChatComposer,
  ChatMessageText,
  MessageBubble,
  PendingAttachments,
  type PendingAttachment,
} from '@coworker/ui/patterns';
import { demoFile } from '../demoFiles';
import { useText } from '../text';
import { Demo } from '../ui';

type ChatEntry = { id: number; author: string; text: string; files?: File[] };

const DEMO_MAX_FILES = 4;

export function ChatSection() {
  const text = useText();
  const [entries, setEntries] = useState<ChatEntry[]>([
    { id: 1, author: text('搭档', 'Counterpart'), text: text('周报草稿已经整理好了。', 'The weekly report draft is ready.') },
    {
      id: 2,
      author: text('我', 'Me'),
      text: text('收到，我把数据页补上。', 'Got it — I will add the data page.'),
      files: [demoFile('usage.csv', 4300)],
    },
  ]);
  const [draft, setDraft] = useState('');
  const [pending, setPending] = useState<PendingAttachment[]>([]);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const message = draft.trim();
    if (!message && pending.length === 0) return;
    const files = pending.map((entry) => entry.file);
    setEntries((current) => [
      ...current,
      { id: current.length + 1, author: text('我', 'Me'), text: message, files },
    ]);
    setDraft('');
    setPending([]);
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
        '草稿、发送重试与已读状态由页面管理；添加附件经 tools 插槽进入发送键所在的工具行，待发列表由 PendingAttachments 呈现。Enter 发送、Shift+Enter 换行，组合态输入不触发发送。',
        'Drafts, retries and read states stay with the page; the tools slot places the attachment picker beside the send button, and PendingAttachments renders the pending list. Enter sends, Shift+Enter breaks a line, and IME composition never sends.',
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
              entry.files?.length ? (
                <AttachmentStrip layout="grid">
                  {entry.files.map((file) => (
                    <AttachmentChip key={file.name} name={file.name} size={file.size} />
                  ))}
                </AttachmentStrip>
              ) : undefined
            }
          />
        ))}
      </div>
      <ChatComposer
        className="demo-composer"
        actionsClassName="demo-composer-actions"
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
        tools={
          <AttachmentPicker
            label={
              <>
                <Paperclip size={14} aria-hidden="true" />
                {text('添加附件', 'Attach files')}
              </>
            }
            count={pending.length}
            maxCount={DEMO_MAX_FILES}
            onAdd={(added) => setPending((current) => [...current, ...added])}
          />
        }
        send={{
          disabled: !draft.trim() && pending.length === 0,
          children: (
            <>
              <span>{text('发送', 'Send')}</span>
              <Send size={15} aria-hidden="true" />
            </>
          ),
        }}
      >
        <PendingAttachments
          entries={pending}
          onRemove={(entry) =>
            setPending((current) => current.filter((candidate) => candidate.key !== entry.key))
          }
          removeLabel={(file) => text(`移除 ${file.name}`, `Remove ${file.name}`)}
        />
      </ChatComposer>
      <p className="demo-caption">
        <ChatMessageText as="span">{text('ChatMessageText 处理双向文本方向。', 'ChatMessageText handles bidirectional text.')}</ChatMessageText>
      </p>
    </Demo>
  );
}
