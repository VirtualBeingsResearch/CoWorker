/**
 * Markdown read into pieces of data: the plain part of what people and
 * partners write — headings, paragraphs, lists, quotations, code, tables and
 * the marks a line of prose carries — wherever in the writing it is, and
 * without losing a letter of it.
 */
import { describe, expect, it } from 'vitest'
import {
  blocksOf,
  inlineOf,
  suggestionOf,
  type Block,
  type Inline,
} from '@coworker/ui/platform/markdown-blocks'

/** A run of prose as the words and marks it was read as. */
const said = (inl: Inline[]): string =>
  inl
    .map((piece) => {
      switch (piece.t) {
        case 'text':
          return piece.text
        case 'code':
          return `\`${piece.text}\``
        case 'link':
          return `[${said(piece.in)}](${piece.href})`
        case 'break':
          return '\n'
        default:
          return `<${piece.t}>${said(piece.in)}</${piece.t}>`
      }
    })
    .join('')

const paragraph = (text: string): Block => ({ t: 'paragraph', in: [{ t: 'text', text }] })

describe('a line of prose', () => {
  it('is words', () => {
    expect(inlineOf('plain words, and 2 * 3 = 6.')).toEqual([
      { t: 'text', text: 'plain words, and 2 * 3 = 6.' },
    ])
    expect(inlineOf('')).toEqual([])
  })

  it.each([
    ['a *b* c', 'a <em>b</em> c'],
    ['a **b** c', 'a <strong>b</strong> c'],
    ['a _b_ c', 'a <em>b</em> c'],
    ['a __b__ c', 'a <strong>b</strong> c'],
    ['a ~~b~~ c', 'a <del>b</del> c'],
    ['***both***', '<strong><em>both</em></strong>'],
    [
      '**one** and *two* and **three**',
      '<strong>one</strong> and <em>two</em> and <strong>three</strong>',
    ],
    ['a **b *c* d** e', 'a <strong>b <em>c</em> d</strong> e'],
    ['**a whole sentence, ending in g**', '<strong>a whole sentence, ending in g</strong>'],
    ['**<img src=x onerror=alert(1)>**', '<strong><img src=x onerror=alert(1)></strong>'],
    ['**https://e.com**', '<strong>[https://e.com](https://e.com)</strong>'],
    ['**[x](https://e.com)**', '<strong>[x](https://e.com)</strong>'],
    ['**a `b` c**', '<strong>a `b` c</strong>'],
    ['_a_ at the start', '<em>a</em> at the start'],
    ['at the end _a_', 'at the end <em>a</em>'],
    ['*a **b* c', '<em>a **b</em> c'],
    ['*a **b** c*', '<em>a <strong>b</strong> c</em>'],
    ['**a **b**', '**a <strong>b</strong>'],
  ])('reads the marks in %s, wherever they are', (text, read) => {
    expect(said(inlineOf(text))).toBe(read)
  })

  it.each([
    '2*3*4',
    'snake_case_name',
    'a * b * c',
    'a ** b ** c',
    '5 * 3 = 15, 2 * 2 = 4',
    'a_b',
    'a *', // An opening mark that is never closed is a letter.
    '**never closed',
    '**a**b', // Neither inside a word.
    'foo**bar** baz',
    '~one~',
    '****four****',
  ])('makes nothing of the marks in %s', (text) => {
    expect(said(inlineOf(text))).toBe(text)
  })

  it('keeps code as code, wherever it is', () => {
    expect(said(inlineOf('run `npm test` now'))).toBe('run `npm test` now')
    expect(said(inlineOf('a `b` and `c`'))).toBe('a `b` and `c`')
    // What is inside code is not read as anything.
    expect(inlineOf('a `*x* [y](https://e.com) <b>` b')).toEqual([
      { t: 'text', text: 'a ' },
      { t: 'code', text: '*x* [y](https://e.com) <b>' },
      { t: 'text', text: ' b' },
    ])
    // A backtick that is never closed is a letter.
    expect(said(inlineOf('a ` b'))).toBe('a ` b')
  })

  it('reads a link wherever it is, and the words of one link hold no other', () => {
    expect(said(inlineOf('see [site](https://e.com) here'))).toBe('see [site](https://e.com) here')
    expect(said(inlineOf('[a `b` *c*](https://e.com "a title")'))).toBe(
      '[a `b` <em>c</em>](https://e.com)',
    )
    expect(said(inlineOf('an ![picture](https://e.com/p.png) here'))).toBe('an [picture]() here')
    expect(said(inlineOf('[https://a.com](https://b.com)'))).toBe('[https://a.com](https://b.com)')
    // An address written as it is, ending before what is written after it.
    expect(said(inlineOf('at https://e.com/x. and more'))).toBe(
      'at [https://e.com/x](https://e.com/x). and more',
    )
    expect(said(inlineOf('[x](https://e.com/a)'))).toBe('[x](https://e.com/a)')
  })

  it('reads what a backslash takes the mark off as a letter', () => {
    expect(said(inlineOf('\\*not\\*'))).toBe('*not*')
    expect(said(inlineOf('a \\[b\\](c) d'))).toBe('a [b](c) d')
    expect(said(inlineOf('a \\*b\\* c'))).toBe('a *b* c')
    expect(inlineOf('\\*not\\*')).toEqual([{ t: 'text', text: '*not*' }])
  })
})

describe('a document', () => {
  it('is read into the pieces it was written as, however its lines end', () => {
    expect(blocksOf('# Title #\r\n\r\nText line one\nline two\r\n\r\n## Second')).toEqual([
      { t: 'heading', level: 1, in: [{ t: 'text', text: 'Title' }] },
      paragraph('Text line one\nline two'),
      { t: 'heading', level: 2, in: [{ t: 'text', text: 'Second' }] },
    ])
    expect(blocksOf('####### seven')).toEqual([paragraph('####### seven')])
  })

  it('keeps code as it was written, by the fence that opened it', () => {
    expect(blocksOf('```ts\nconst a = 1\n\nconst b = `<x>`\n# not a heading\n```\nafter')).toEqual([
      { t: 'code', text: 'const a = 1\n\nconst b = `<x>`\n# not a heading', lang: 'ts' },
      paragraph('after'),
    ])
    expect(blocksOf('~~~~\nnot closed')).toEqual([{ t: 'code', text: 'not closed', lang: '' }])
    // What is said of a fence after its first word is its own, and is not the language.
    expect(blocksOf('```js{x:1}\ncode\n```')).toEqual([
      { t: 'code', text: 'code', lang: 'js{x:1}' },
    ])
    // The filename a code block carries in its fence is not its language.
    expect(blocksOf('```ts filename="retry-backoff.ts"\ncode\n```')).toEqual([
      { t: 'code', text: 'code', lang: 'ts' },
    ])
    expect(blocksOf('```filename="retry-backoff.ts"\ncode\n```')).toEqual([
      { t: 'code', text: 'code', lang: '' },
    ])
  })

  it('reads what the host writes a revision suggestion as', () => {
    const text =
      '```suggestion id=sug_1 author=coworker@team.example\n<<<\nwhat it is\n===\nwhat it would be\n>>>\n```'
    expect(blocksOf(text)).toEqual([
      {
        t: 'suggestion',
        id: 'sug_1',
        author: 'coworker@team.example',
        before: 'what it is',
        after: 'what it would be',
      },
    ])
    expect(suggestionOf('<<<\na\n===\nb\n>>>', '')).toEqual({
      t: 'suggestion',
      id: '',
      author: '',
      before: 'a',
      after: 'b',
    })
    // A suggestion that only adds says nothing of what the text was; one that
    // only takes away says nothing of what it would be.
    expect(suggestionOf('<<<\n\n===\nnew words\n>>>', 'id=sug_2')).toEqual({
      t: 'suggestion',
      id: 'sug_2',
      author: '',
      before: '',
      after: 'new words',
    })
    expect(suggestionOf('<<<\nold words\n===\n\n>>>', '')).toEqual({
      t: 'suggestion',
      id: '',
      author: '',
      before: 'old words',
      after: '',
    })
  })

  it('reads lists, with what is inside an item and what is under it', () => {
    interface Item {
      done: boolean | null
      blocks: Block[]
    }
    const item = (text: string, done: boolean | null = null): Item => ({
      done,
      blocks: [paragraph(text)],
    })
    expect(blocksOf('- one\n- [x] done\n- [ ] not yet\n  still in the item')).toEqual([
      {
        t: 'list',
        ordered: false,
        start: 1,
        items: [item('one'), item('done', true), item('not yet\nstill in the item', false)],
      },
    ])
    expect(blocksOf('3. three\n4. four')).toEqual([
      { t: 'list', ordered: true, start: 3, items: [item('three'), item('four')] },
    ])
    expect(blocksOf('- a\n  - a1\n  - a2\n- b')).toEqual([
      {
        t: 'list',
        ordered: false,
        start: 1,
        items: [
          {
            done: null,
            blocks: [
              paragraph('a'),
              { t: 'list', ordered: false, start: 1, items: [item('a1'), item('a2')] },
            ],
          },
          item('b'),
        ],
      },
    ])
    expect(blocksOf('1. one\n   - inner\n2. two')).toEqual([
      {
        t: 'list',
        ordered: true,
        start: 1,
        items: [
          {
            done: null,
            blocks: [
              paragraph('one'),
              { t: 'list', ordered: false, start: 1, items: [item('inner')] },
            ],
          },
          item('two'),
        ],
      },
    ])
    // A list of the other kind at the same level is a list of its own, and so is what follows a blank line.
    expect(blocksOf('- a\n1. b')).toEqual([
      { t: 'list', ordered: false, start: 1, items: [item('a')] },
      { t: 'list', ordered: true, start: 1, items: [item('b')] },
    ])
    expect(blocksOf('- a\n\n- b')).toEqual([
      { t: 'list', ordered: false, start: 1, items: [item('a')] },
      { t: 'list', ordered: false, start: 1, items: [item('b')] },
    ])
  })

  it('reads a quotation, with what is quoted in it', () => {
    expect(blocksOf('> quoted **words**\n> more\n\nafter')).toEqual([
      {
        t: 'quote',
        blocks: [
          {
            t: 'paragraph',
            in: [
              { t: 'text', text: 'quoted ' },
              { t: 'strong', in: [{ t: 'text', text: 'words' }] },
              { t: 'text', text: '\nmore' },
            ],
          },
        ],
      },
      paragraph('after'),
    ])
  })

  it.each(['---', '***', '___', '- - -', '* * *'])('reads %s as a rule', (rule) => {
    expect(blocksOf(rule)).toEqual([{ t: 'hr' }])
  })

  it('reads a table, cell by cell', () => {
    expect(blocksOf('| a | b |\n| --- | :-: |\n| 1 | 2 |\n| x \\| y | 4 |')).toEqual([
      {
        t: 'table',
        head: ['a', 'b'],
        rows: [
          ['1', '2'],
          ['x | y', '4'],
        ],
      },
    ])
    // Without the line of dashes it is not a table.
    expect(blocksOf('| a | b |\n| 1 | 2 |')).toEqual([paragraph('| a | b |\n| 1 | 2 |')])
  })

  it('does not read what the host writes as a comment', () => {
    expect(blocksOf('<!-- blk:abc -->\na\n<!-- one\nline -->\nb')).toEqual([
      paragraph('a'),
      paragraph('b'),
    ])
  })
})
