import * as React from 'react'

function inline(textValue: string, keyPrefix: string): React.ReactNode[] {
  const nodes: React.ReactNode[] = []
  const pattern =
    /(\[([^\]]+)\]\((https?:\/\/[^\s)]+)\))|(`([^`]+)`)|(\*\*([^*]+)\*\*)|(\*([^*\n]+)\*)/g
  let last = 0
  let index = 0
  for (const match of textValue.matchAll(pattern)) {
    const start = match.index ?? 0
    if (start > last) nodes.push(textValue.slice(last, start))
    const key = `${keyPrefix}-i${index++}`
    if (match[2] && match[3]) {
      nodes.push(
        React.createElement(
          'a',
          {
            key,
            href: match[3],
            target: '_blank',
            rel: 'noreferrer noopener',
            style: {
              color: 'var(--dsw-alias-link, var(--dsw-alias-brand-primary, #4d6bfe))',
            },
          },
          match[2],
        ),
      )
    } else if (match[5]) {
      nodes.push(React.createElement('code', { key }, match[5]))
    } else if (match[7]) {
      nodes.push(React.createElement('strong', { key }, inline(match[7], key)))
    } else if (match[9]) {
      nodes.push(React.createElement('em', { key }, inline(match[9], key)))
    }
    last = start + match[0].length
  }
  if (last < textValue.length) nodes.push(textValue.slice(last))
  return nodes
}

function paragraph(lines: string[], key: string): React.ReactNode {
  return React.createElement('p', { key }, inline(lines.join('\n'), key))
}

/** Small, dependency-free Markdown renderer. It never uses `dangerouslySetInnerHTML`. */
export function Markdown(props: { text: string }): React.ReactElement {
  const lines = props.text.replace(/\r\n/g, '\n').split('\n')
  const blocks: React.ReactNode[] = []
  let index = 0
  let key = 0
  while (index < lines.length) {
    const line = lines[index] ?? ''
    if (line.startsWith('```')) {
      const language = line.slice(3).trim()
      const body: string[] = []
      index += 1
      while (index < lines.length && !(lines[index] ?? '').startsWith('```')) {
        body.push(lines[index] ?? '')
        index += 1
      }
      index += 1
      blocks.push(
        React.createElement(
          'pre',
          { key: `code-${key++}` },
          React.createElement(
            'div',
            {
              style: {
                fontSize: 11,
                opacity: 0.6,
                marginBottom: 4,
                fontFamily: 'var(--ds-font-family-code)',
              },
            },
            language || 'code',
          ),
          React.createElement('code', null, body.join('\n')),
        ),
      )
      continue
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(line)
    if (heading) {
      const level = Math.min(6, Math.max(1, heading[1]?.length ?? 1))
      blocks.push(
        React.createElement(
          `h${level}`,
          {
            key: `h-${key++}`,
            style: {
              margin: level <= 2 ? '10px 0 6px' : '8px 0 4px',
              fontSize: level === 1 ? 17 : level === 2 ? 15 : 14,
              lineHeight: 1.35,
            },
          },
          inline(heading[2] ?? '', `h-${key}`),
        ),
      )
      index += 1
      continue
    }
    if (/^\s*[-*+]\s+/.test(line)) {
      const items: string[] = []
      while (index < lines.length && /^\s*[-*+]\s+/.test(lines[index] ?? '')) {
        items.push((lines[index] ?? '').replace(/^\s*[-*+]\s+/, ''))
        index += 1
      }
      blocks.push(
        React.createElement(
          'ul',
          { key: `ul-${key++}` },
          items.map((item, itemIndex) =>
            React.createElement('li', { key: `li-${itemIndex}` }, inline(item, `li-${itemIndex}`)),
          ),
        ),
      )
      continue
    }
    if (/^\s*\d+[.)]\s+/.test(line)) {
      const items: string[] = []
      while (index < lines.length && /^\s*\d+[.)]\s+/.test(lines[index] ?? '')) {
        items.push((lines[index] ?? '').replace(/^\s*\d+[.)]\s+/, ''))
        index += 1
      }
      blocks.push(
        React.createElement(
          'ol',
          { key: `ol-${key++}` },
          items.map((item, itemIndex) =>
            React.createElement('li', { key: `li-${itemIndex}` }, inline(item, `li-${itemIndex}`)),
          ),
        ),
      )
      continue
    }
    if (/^\s*>\s?/.test(line)) {
      const quoted: string[] = []
      while (index < lines.length && /^\s*>\s?/.test(lines[index] ?? '')) {
        quoted.push((lines[index] ?? '').replace(/^\s*>\s?/, ''))
        index += 1
      }
      blocks.push(
        React.createElement(
          'blockquote',
          { key: `quote-${key++}` },
          inline(quoted.join('\n'), `quote-${key}`),
        ),
      )
      continue
    }
    if (/^\s*([-*_])\s*\1\s*\1[\s\S]*$/.test(line)) {
      blocks.push(
        React.createElement('hr', {
          key: `hr-${key++}`,
          style: {
            border: 'none',
            borderTop: '0.5px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.16))',
            margin: '10px 0',
          },
        }),
      )
      index += 1
      continue
    }
    if (line.trim() === '') {
      index += 1
      continue
    }
    const collected: string[] = [line]
    index += 1
    while (
      index < lines.length &&
      (lines[index] ?? '').trim() !== '' &&
      !/^(#{1,6}\s|```|\s*[-*+]\s|\s*\d+[.)]\s|\s*>)/.test(lines[index] ?? '')
    ) {
      collected.push(lines[index] ?? '')
      index += 1
    }
    blocks.push(paragraph(collected, `p-${key++}`))
  }
  return React.createElement('div', { className: 'cw-markdown' }, blocks)
}
