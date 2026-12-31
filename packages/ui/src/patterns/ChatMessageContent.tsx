import katex from 'katex'
import { Fragment, useMemo, type ReactNode } from 'react'
import {
  parseChatMarkdown,
  type ChatBlock,
  type ChatInline,
  type MessageMention,
} from './chatMarkdown.js'
import { ChatCodeBlock } from './chatCodeBlock.js'
import css from './ChatMessageContent.module.css'

export type ChatMessageContentProps = {
  text: string
  className?: string
  mentions?: readonly MessageMention[]
  mentionAll?: boolean
  breaks?: boolean
  copyCodeLabel?: string
  copiedCodeLabel?: string
  onCopyCode?: (code: string) => void
}

function renderKatexMathML(expr: string, displayMode: boolean): string | null {
  try {
    return katex.renderToString(expr, {
      displayMode,
      output: 'mathml',
      trust: false,
      strict: false,
      throwOnError: true,
    })
  } catch {
    return null
  }
}

function MathView({ text, display }: { text: string; display: boolean }) {
  const mathml = useMemo(() => renderKatexMathML(text, display), [text, display])
  if (!mathml) {
    return display ? (
      <pre className={css.mathFallback} data-cw-math="block">
        <code>{text}</code>
      </pre>
    ) : (
      <code className={css.inlineCode} data-cw-math="inline">
        {text}
      </code>
    )
  }
  if (display) {
    return (
      <div
        className={css.mathBlock}
        data-cw-math="block"
        tabIndex={0}
        dangerouslySetInnerHTML={{ __html: mathml }}
      />
    )
  }
  return (
    <span
      className={css.mathInline}
      data-cw-math="inline"
      dangerouslySetInnerHTML={{ __html: mathml }}
    />
  )
}

function renderInlines(nodes: readonly ChatInline[], prefix = ''): ReactNode[] {
  return nodes.map((node, index) => {
    const key = `${prefix}${index}`
    switch (node.t) {
      case 'text':
        return <Fragment key={key}>{node.text}</Fragment>
      case 'break':
        return <br key={key} />
      case 'code':
        return (
          <code key={key} className={css.inlineCode}>
            {node.text}
          </code>
        )
      case 'strong':
        return (
          <strong key={key} className={css.strong}>
            {renderInlines(node.in, `${key}-`)}
          </strong>
        )
      case 'em':
        return <em key={key}>{renderInlines(node.in, `${key}-`)}</em>
      case 'del':
        return <del key={key}>{renderInlines(node.in, `${key}-`)}</del>
      case 'link':
        return (
          <a
            key={key}
            href={node.href}
            className={css.link}
            target="_blank"
            rel="noopener noreferrer"
          >
            {renderInlines(node.in, `${key}-`)}
          </a>
        )
      case 'mention':
        return (
          <span
            key={key}
            className={css.mention}
            data-cw-message-mention="true"
            data-self={node.self ? 'true' : undefined}
          >
            {node.text}
          </span>
        )
      case 'math':
        return <MathView key={key} text={node.text} display={false} />
    }
  })
}

function BlockView({
  block,
  copyCodeLabel,
  copiedCodeLabel,
  onCopyCode,
}: {
  block: ChatBlock
  copyCodeLabel: string
  copiedCodeLabel: string
  onCopyCode?: (code: string) => void
}): ReactNode {
  switch (block.t) {
    case 'heading': {
      const level = Math.min(6, Math.max(1, block.level))
      const Tag = `h${level}` as 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6'
      const sizeClass = css[`h${level}` as keyof typeof css]
      return (
        <Tag className={[css.heading, sizeClass].filter(Boolean).join(' ')}>
          {renderInlines(block.in)}
        </Tag>
      )
    }
    case 'paragraph':
      return <p className={css.paragraph}>{renderInlines(block.in)}</p>
    case 'code':
      return (
        <ChatCodeBlock
          lang={block.lang}
          text={block.text}
          copyCodeLabel={copyCodeLabel}
          copiedCodeLabel={copiedCodeLabel}
          onCopyCode={onCopyCode}
        />
      )
    case 'math':
      return <MathView text={block.text} display />
    case 'quote':
      return (
        <blockquote className={css.quote}>
          {block.blocks.map((child, idx) => (
            <BlockView
              key={idx}
              block={child}
              copyCodeLabel={copyCodeLabel}
              copiedCodeLabel={copiedCodeLabel}
              onCopyCode={onCopyCode}
            />
          ))}
        </blockquote>
      )
    case 'list': {
      const hasTasks = block.items.some((item) => item.done !== null)
      const ListTag = block.ordered ? 'ol' : 'ul'
      return (
        <ListTag
          className={[css.list, hasTasks ? css.taskList : undefined].filter(Boolean).join(' ')}
          start={block.ordered && block.start !== 1 ? block.start : undefined}
        >
          {block.items.map((item, idx) => (
            <li key={idx} className={item.done !== null ? css.taskItem : undefined}>
              {item.done !== null && (
                <span
                  className={css.taskBox}
                  data-done={item.done ? 'true' : undefined}
                  aria-hidden="true"
                >
                  {item.done ? '[x]' : '[ ]'}
                </span>
              )}
              <div>
                {item.blocks.map((child, childIdx) => (
                  <BlockView
                    key={childIdx}
                    block={child}
                    copyCodeLabel={copyCodeLabel}
                    copiedCodeLabel={copiedCodeLabel}
                    onCopyCode={onCopyCode}
                  />
                ))}
              </div>
            </li>
          ))}
        </ListTag>
      )
    }
    case 'hr':
      return <hr className={css.hr} />
    case 'table':
      return (
        <div className={css.tableWrap} tabIndex={0}>
          <table className={css.table}>
            <thead>
              <tr>
                {block.head.map((cell, idx) => (
                  <th key={idx}>{renderInlines(cell)}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {block.rows.map((row, rowIdx) => (
                <tr key={rowIdx}>
                  {row.map((cell, cellIdx) => (
                    <td key={cellIdx}>{renderInlines(cell)}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )
  }
}

export function ChatMessageContent({
  text,
  className,
  mentions,
  mentionAll,
  breaks = true,
  copyCodeLabel = 'Copy',
  copiedCodeLabel = 'Copied',
  onCopyCode,
}: ChatMessageContentProps) {
  const blocks = useMemo(
    () => parseChatMarkdown(text, { mentions, mentionAll, breaks }),
    [text, mentions, mentionAll, breaks],
  )
  if (blocks.length === 0) return null
  return (
    <div
      className={[css.content, className].filter(Boolean).join(' ')}
      dir="auto"
      data-cw-message-content="true"
    >
      {blocks.map((block, index) => (
        <BlockView
          key={index}
          block={block}
          copyCodeLabel={copyCodeLabel}
          copiedCodeLabel={copiedCodeLabel}
          onCopyCode={onCopyCode}
        />
      ))}
    </div>
  )
}
