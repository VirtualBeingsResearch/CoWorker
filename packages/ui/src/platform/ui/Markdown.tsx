/*
 * Markdown on a page: every piece the reader made is made into an element
 * here, and nothing else is. There is no HTML on this path — a tag in the
 * text is text, an attribute is text — and a link is an anchor only when a
 * page may follow it.
 */
import { pwClass } from '../classes.js'
import { useMemo, type ReactNode } from 'react'
import { blocksOf, type Block, type Inline } from '../markdownBlocks.js'
import { diffLines, safeHref, withoutBlockMarks } from '../models.js'
import { useTr } from '../../i18n.js'
import chatCss from '../../patterns/ChatMessageContent.module.css'
import { ChatCodeBlock } from '../../patterns/chatCodeBlock.js'

import { Button } from '../../primitives/index.js'

/** What a page lets the person do with a revision suggestion it shows. Absent where the page only reads. */
export interface Deciding {
  canDecide: boolean
  busy: ReadonlySet<string>
  decide(id: string, decision: 'accept' | 'reject'): void
}

export function Markdown({
  text,
  bare = false,
  deciding,
}: {
  text: string
  bare?: boolean
  deciding?: Deciding
}) {
  const blocks = useMemo(() => blocksOf(bare ? text : withoutBlockMarks(text)), [text, bare])
  return (
    <div className={pwClass('pw-md')}>
      {blocks.map((block, at) => (
        <BlockView key={at} block={block} deciding={deciding} />
      ))}
    </div>
  )
}

/** A revision suggestion: what the text is in red, what it would be in green, and — for whoever may — to take it or to turn it down. */
export function SuggestionBlock({
  block,
  deciding,
}: {
  block: Extract<Block, { t: 'suggestion' }>
  deciding?: Deciding
}): ReactNode {
  const tr = useTr()
  // A suggestion that only adds has no text to take away, and one that only
  // takes away has none to add: the empty side is not drawn as a blank line.
  const lines = useMemo(
    () =>
      diffLines(block.before, block.after).filter(
        (line) => line.text !== '' || (line.op !== 'del' && line.op !== 'add'),
      ),
    [block.before, block.after],
  )
  return (
    <aside
      className={pwClass('pw-suggestion')}
      data-pw-suggestion={block.id}
      aria-label={tr('platform.ui.suggestion.title')}
    >
      <header className={pwClass('pw-suggestion-head')}>
        <strong>{tr('platform.ui.suggestion.title')}</strong>
        <span className={pwClass('pw-muted')}>
          {tr('platform.ui.suggestion.by', { who: block.author.split('@')[1] ?? block.author })}
        </span>
      </header>
      <div className={pwClass('pw-suggestion-diff')}>
        {lines.map((line, at) => (
          <div
            key={at}
            className={pwClass(`pw-diff-line pw-diff-${line.op}`)}
            data-pw-diff={line.op}
          >
            <span className={pwClass('pw-diff-mark')} aria-hidden="true">
              {line.op === 'add' ? '+' : line.op === 'del' ? '−' : ' '}
            </span>
            {line.text || ' '}
          </div>
        ))}
      </div>
      {deciding?.canDecide && (
        <footer className={pwClass('pw-suggestion-foot')}>
          <Button
            variant="primary"
            size="sm"
            disabled={deciding.busy.has(block.id)}
            data-pw-decide="accept"
            onClick={() => deciding.decide(block.id, 'accept')}
          >
            {tr('platform.ui.suggestion.accept')}
          </Button>
          <Button
            size="sm"
            disabled={deciding.busy.has(block.id)}
            data-pw-decide="reject"
            onClick={() => deciding.decide(block.id, 'reject')}
          >
            {tr('platform.ui.suggestion.reject')}
          </Button>
        </footer>
      )}
    </aside>
  )
}

function BlockView({ block, deciding }: { block: Block; deciding?: Deciding }): ReactNode {
  const tr = useTr()
  switch (block.t) {
    case 'heading': {
      const Tag = `h${Math.min(6, block.level)}` as 'h1'
      return <Tag>{prose(block.in)}</Tag>
    }
    case 'paragraph':
      return <p>{prose(block.in)}</p>
    case 'code':
      return (
        // Drawn nowhere: a diagram's source is shown as the words it is, and never handed to anything that would draw it.
        <div data-pw-lang={block.lang === 'mermaid' ? 'text' : block.lang.slice(0, 24)}>
          <ChatCodeBlock
            lang={block.lang === 'mermaid' ? 'text' : block.lang.slice(0, 24)}
            text={block.text}
            copyCodeLabel={tr('platform.ui.editor.codeCopy')}
            copiedCodeLabel={tr('platform.ui.common.copied')}
          />
        </div>
      )
    case 'suggestion':
      return <SuggestionBlock block={block} deciding={deciding} />
    case 'quote':
      return (
        <blockquote className={pwClass('pw-md-quote')}>
          {block.blocks.map((inner, at) => (
            <BlockView key={at} block={inner} deciding={deciding} />
          ))}
        </blockquote>
      )
    case 'hr':
      return <hr className={pwClass('pw-md-rule')} />
    case 'table':
      return (
        <table className={pwClass('pw-md-table')}>
          <thead>
            <tr>
              {block.head.map((cell, at) => (
                <th key={at}>{cell}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {block.rows.map((row, at) => (
              <tr key={at}>
                {block.head.map((_, cell) => (
                  <td key={cell}>{row[cell] ?? ''}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      )
    case 'list': {
      const Tag = block.ordered ? 'ol' : 'ul'
      return (
        <Tag className={pwClass('pw-md-list')} start={block.ordered ? block.start : undefined}>
          {block.items.map((item, at) => (
            <li key={at} className={pwClass(item.done === null ? undefined : 'pw-md-task')}>
              {item.done !== null && (
                <span className={pwClass('pw-md-box')} aria-hidden="true">
                  {item.done ? '✓' : ''}
                </span>
              )}
              {item.blocks.map((inner, atInner) =>
                inner.t === 'paragraph' ? (
                  <p key={atInner}>{prose(inner.in)}</p>
                ) : (
                  <BlockView key={atInner} block={inner} deciding={deciding} />
                ),
              )}
            </li>
          ))}
        </Tag>
      )
    }
  }
}

/** A run of prose. */
export function prose(inl: Inline[]): ReactNode {
  return inl.map((piece, at) => <InlineView key={at} piece={piece} />)
}

function InlineView({ piece }: { piece: Inline }): ReactNode {
  const tr = useTr()
  switch (piece.t) {
    case 'text':
      return piece.text
    case 'break':
      return <br />
    case 'code':
      return <code className={chatCss.inlineCode}>{piece.text}</code>
    case 'strong':
      return <strong>{prose(piece.in)}</strong>
    case 'em':
      return <em>{prose(piece.in)}</em>
    case 'del':
      return <del>{prose(piece.in)}</del>
    case 'link': {
      if (piece.driveUri)
        return (
          <span className={pwClass('pw-md-image-chip')} data-pw-drive-image={piece.driveUri}>
            {prose(piece.in)}
          </span>
        )
      const href = safeHref(piece.href)
      // Not a link a page may follow: shown as its words, and marked so that a test can find it.
      if (!href)
        return (
          <span
            className={pwClass('pw-md-not-a-link')}
            data-pw-refused-link
            title={tr('platform.ui.link.refused')}
          >
            {prose(piece.in)}
          </span>
        )
      const away = /^[a-z]+:/i.test(href)
      return away ? (
        <a href={href} target="_blank" rel="noopener noreferrer nofollow">
          {prose(piece.in)}
        </a>
      ) : (
        <a href={href}>{prose(piece.in)}</a>
      )
    }
  }
}
