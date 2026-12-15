/**
 * Changing a document on the server: a suggestion accepted or declined, and
 * blocks patched — without touching what an editor wrote elsewhere in the
 * document meanwhile, and without letting an account that may only suggest
 * change anything else.
 */
import { describe, expect, it } from 'vitest'
import * as Y from 'yjs'
import { isPlatformError } from '../../src/errors.js'
import {
  blocksFromMarkdown,
  markdownOfBlock,
  parseMarkdownBlocks,
} from '../../src/collab/blocks.js'
import {
  createPlatformDocSchema,
  DOCUMENT_FRAGMENT,
  SUGGESTION_DELETE,
  SUGGESTION_INSERT,
  seedYDocFromProseMirror,
  withOwnBlockIds,
} from '../../src/collab/schema.js'
import {
  blocksOf,
  changeDocument,
  documentText,
  idOf,
  patchBlocks,
  readDocument,
  suggestionChange,
  suggestionOnlyViolation,
  suggestionsIn,
} from '../../src/collab/transform.js'

const schema = createPlatformDocSchema()
const AT = '2026-12-12T09:00:00.000Z'
const AUTHOR = 'acc_01HZX0NCK0000000000000'
const PEER = 'acc_01HZX0PEER0000000000000'
const SUGGESTION = 'sug_01HZX0SUGG000000000000'
const OTHER = 'sug_01HZX0OTHR000000000000'

/** A document made of the Markdown of its blocks, each block given an id. */
const document = (...markdown: string[]): Y.Doc =>
  seedYDocFromProseMirror(
    schema.node(
      'doc',
      null,
      markdown.flatMap((text) => blocksFromMarkdown(text, schema)),
    ),
  )

/** A copy of a document, to change without the original moving. */
const copyOf = (yDoc: Y.Doc): Y.Doc => {
  const copy = new Y.Doc()
  Y.applyUpdate(copy, Y.encodeStateAsUpdate(yDoc))
  return copy
}

/** What was written to `other` since it was `yDoc`, as an update for `yDoc`. */
const wrote = (yDoc: Y.Doc, other: Y.Doc): Uint8Array =>
  Y.encodeStateAsUpdate(other, Y.encodeStateVector(yDoc))

const textOf = (yDoc: Y.Doc, block: number): Y.XmlText =>
  (yDoc.getXmlFragment(DOCUMENT_FRAGMENT).get(block) as Y.XmlElement).get(0) as Y.XmlText

/** The ids of a document's blocks. Every document the tests read three of has three. */
const ids = (yDoc: Y.Doc): [string, string, string, ...string[]] =>
  blocksOf(readDocument(yDoc, schema).doc).map((block) => idOf(block.node)) as [
    string,
    string,
    string,
    ...string[],
  ]

const marks = (name: string, suggestionId: string, authorId = AUTHOR) => ({
  [name]: { suggestionId, authorId, createdAt: AT, linkedUri: null },
})

/** An editor proposes to add `text` at `at` of a block. */
const propose = (
  yDoc: Y.Doc,
  block: number,
  at: number,
  text: string,
  suggestionId = SUGGESTION,
  authorId = AUTHOR,
): void => {
  textOf(yDoc, block).insert(at, text, marks(SUGGESTION_INSERT, suggestionId, authorId))
}

/** An editor proposes that `length` words of a block go. */
const proposeToGo = (
  yDoc: Y.Doc,
  block: number,
  from: number,
  length: number,
  suggestionId = SUGGESTION,
  authorId = AUTHOR,
): void => {
  textOf(yDoc, block).format(from, length, marks(SUGGESTION_DELETE, suggestionId, authorId))
}

const decide = (yDoc: Y.Doc, suggestionId: string, decision: 'accepted' | 'rejected') =>
  changeDocument(yDoc, suggestionChange(suggestionId, decision))

const context = (mode: 'direct' | 'suggestion') => ({
  mode,
  authorId: AUTHOR,
  suggestionId: SUGGESTION,
  createdAt: AT,
})

const outcome = (run: () => unknown): string => {
  try {
    run()
    return 'done'
  } catch (thrown) {
    if (!isPlatformError(thrown)) return `driver error: ${String(thrown)}`
    return thrown.details ? `${thrown.code} ${JSON.stringify(thrown.details)}` : thrown.code
  }
}

describe('a document and its blocks', () => {
  it('gives every top-level block an id of its own, and none to a block inside one', () => {
    const yDoc = document('# 标题', '第一段。', '- 一\n- 二', '> 引用')
    const blocks = blocksOf(readDocument(yDoc, schema).doc)
    expect(blocks.map((block) => block.node.type.name)).toEqual([
      'heading',
      'paragraph',
      'bulletList',
      'blockquote',
    ])
    const own = blocks.map((block) => idOf(block.node))
    expect(new Set(own).size).toBe(4)
    expect(own.every((id) => /^blk_[0-9A-HJKMNP-TV-Z]{26}$/.test(id))).toBe(true)
    // A list item and the paragraph inside it, like the paragraph inside a
    // quotation, are not blocks of their own: they have no id.
    const inside = (block: number): string[] => {
      const found: string[] = []
      blocks[block]!.node.descendants((node) => {
        if (node.isText) return false
        if (node !== blocks[block]!.node)
          found.push(
            `${node.type.name}:${node.attrs.block_id === undefined ? 'none' : String(node.attrs.block_id)}`,
          )
        return true
      })
      return found
    }
    expect(inside(2)).toEqual([
      'listItem:none',
      'paragraph:null',
      'listItem:none',
      'paragraph:null',
    ])
    expect(inside(3)).toEqual(['paragraph:null'])
  })

  it('gives an id to a block that has none and to one that repeats another, and leaves the rest', () => {
    const paragraph = (text: string) =>
      schema.node('paragraph', { block_id: null }, schema.text(text))
    const heading = paragraph('标题')
    const first = paragraph('第一段')
    const second = paragraph('第二段')
    const shared = 'blk_01HZX0SHARED000000000000000'
    const doc = schema.node('doc', null, [
      heading,
      first.type.create({ block_id: shared }, first.content),
      second.type.create({ block_id: shared }, second.content),
    ])
    expect(withOwnBlockIds(schema, withOwnBlockIds(schema, doc)!)).toBeNull()
    const fixed = blocksOf(withOwnBlockIds(schema, doc)!)
    expect(fixed.map((block) => idOf(block.node)).slice(1)).toEqual([
      shared,
      fixed[2]!.node.attrs.block_id,
    ])
    expect(fixed[2]!.node.attrs.block_id).not.toBe(shared)
    expect(fixed[0]!.node.attrs.block_id).toMatch(/^blk_[0-9A-HJKMNP-TV-Z]{26}$/)
  })

  it('reads a block as the Markdown it was written as', () => {
    const written = [
      '# 标题',
      '第一段，有两句话。',
      '- 一\n- 二',
      '1. 甲\n2. 乙',
      '> 引用的话',
      '```txt\n行一\n行二\n```',
    ]
    const blocks = blocksOf(readDocument(document(...written), schema).doc)
    expect(blocks.map((block) => markdownOfBlock(block.node))).toEqual([
      '# 标题',
      '第一段，有两句话。',
      '- 一\n- 二',
      '1. 甲\n2. 乙',
      '> 引用的话',
      '~~~txt\n行一\n行二\n~~~',
    ])
    // Code that itself contains a fence is put behind a longer one.
    const fenced = blocksFromMarkdown('~~~~ts\n代码\n~~~\n还有一行\n~~~~', schema)[0]!
    expect(markdownOfBlock(fenced)).toBe('~~~~ts\n代码\n~~~\n还有一行\n~~~~')
    expect(parseMarkdownBlocks('第一行\n第二行\n\n- 甲\n- 乙')).toEqual([
      { kind: 'paragraph', text: '第一行 第二行' },
      { kind: 'bulletList', text: '甲\n乙', items: ['甲', '乙'] },
    ])
    // Code that was left open runs to the end.
    expect(parseMarkdownBlocks('正文\n```txt\n未闭合')).toEqual([
      { kind: 'paragraph', text: '正文' },
      { kind: 'codeBlock', text: '未闭合', language: 'txt' },
    ])
  })
})

describe('accepting or declining a suggestion', () => {
  it('takes a suggestion in without touching what an editor wrote elsewhere meanwhile', () => {
    const live = document('第一段。', '第二段。')
    propose(live, 1, 4, '改好了。')
    const [first, second] = ids(live)
    // The decision is made on the state the approver saw.
    const seen = copyOf(live)
    // An editor's update, written to the same state, arrives at the live document first.
    const editor = copyOf(live)
    textOf(editor, 0).insert(4, '有人刚补了一句。')
    Y.applyUpdate(live, wrote(live, editor))

    const { update } = decide(seen, SUGGESTION, 'accepted')
    Y.applyUpdate(live, update!)
    const doc = readDocument(live, schema).doc
    expect(documentText(doc)).toBe('第一段。有人刚补了一句。\n\n第二段。改好了。')
    expect(suggestionsIn(doc).size).toBe(0)
    expect(ids(live)).toEqual([first, second])
  })

  it('leaves a proposed insertion out when it is declined, and takes its block with it', () => {
    const yDoc = document('第一段。', '新加的一段。', '最后一段。')
    const [first, , last] = ids(yDoc)
    // The middle block is all proposal.
    textOf(yDoc, 1).delete(0, textOf(yDoc, 1).length)
    textOf(yDoc, 1).insert(0, '新加的一段。', marks(SUGGESTION_INSERT, SUGGESTION))
    const { update } = decide(yDoc, SUGGESTION, 'rejected')
    Y.applyUpdate(yDoc, update!)
    expect(documentText(readDocument(yDoc, schema).doc)).toBe('第一段。\n\n最后一段。')
    expect(ids(yDoc)).toEqual([first, last])
    expect(suggestionsIn(readDocument(yDoc, schema).doc).size).toBe(0)
  })

  it('makes a proposed deletion when it is accepted, and takes a block it empties with it', () => {
    const yDoc = document('留着这一句。删掉这一句。', '另一段。')
    const [first, second] = ids(yDoc)
    proposeToGo(yDoc, 0, 6, 6)
    const kept = decide(yDoc, SUGGESTION, 'accepted')
    Y.applyUpdate(yDoc, kept.update!)
    expect(documentText(readDocument(yDoc, schema).doc)).toBe('留着这一句。\n\n另一段。')
    expect(ids(yDoc)).toEqual([first, second])

    // A paragraph that was all proposal to go goes altogether.
    const whole = document('整段都要删。', '另一段。')
    const [, stays] = ids(whole)
    proposeToGo(whole, 0, 0, 6)
    Y.applyUpdate(whole, decide(whole, SUGGESTION, 'accepted').update!)
    expect(ids(whole)).toEqual([stays])
    expect(documentText(readDocument(whole, schema).doc)).toBe('另一段。')

    // Declining leaves the words where they were.
    const keptWords = document('别删这句。', '另一段。')
    proposeToGo(keptWords, 0, 0, 5)
    Y.applyUpdate(keptWords, decide(keptWords, SUGGESTION, 'rejected').update!)
    expect(documentText(readDocument(keptWords, schema).doc)).toBe('别删这句。\n\n另一段。')
    expect(suggestionsIn(readDocument(keptWords, schema).doc).size).toBe(0)
  })

  it('keeps the only block a document has, and one with another suggestion still pending in it', () => {
    // The document always has a block.
    const only = document('只有这一段。')
    const [id] = ids(only)
    proposeToGo(only, 0, 0, 6)
    Y.applyUpdate(only, decide(only, SUGGESTION, 'accepted').update!)
    expect(ids(only)).toEqual([id])
    expect(documentText(readDocument(only, schema).doc)).toBe('')

    // Another account's proposal is in the same paragraph: the paragraph stays for it.
    const shared = document('第一段。', '有人要加的话。还要再加一句。')
    const [first, second] = ids(shared)
    textOf(shared, 1).delete(0, textOf(shared, 1).length)
    textOf(shared, 1).insert(0, '有人要加的话。', marks(SUGGESTION_INSERT, OTHER, PEER))
    textOf(shared, 1).insert(7, '还要再加一句。', marks(SUGGESTION_INSERT, SUGGESTION))
    Y.applyUpdate(shared, decide(shared, SUGGESTION, 'rejected').update!)
    expect(ids(shared)).toEqual([first, second])
    const left = suggestionsIn(readDocument(shared, schema).doc)
    expect([...left.keys()]).toEqual([OTHER])
    expect(left.get(OTHER)).toMatchObject({ author_id: PEER, insert: '有人要加的话。' })

    // A suggestion that is not in the document changes nothing.
    expect(decide(shared, SUGGESTION, 'accepted').update).toBeNull()
  })
})

describe('patching blocks', () => {
  const patch = (
    yDoc: Y.Doc,
    ops: Parameters<typeof patchBlocks>[1],
    mode: 'direct' | 'suggestion' = 'direct',
  ) => {
    const made = patchBlocks(yDoc, ops, context(mode))
    Y.applyUpdate(yDoc, made.update!)
    return made
  }

  it('replaces a block where it stands and keeps its id, adds blocks beside one, and takes one out', () => {
    const yDoc = document('第一段。', '第二段。', '第三段。')
    const [first, , third] = ids(yDoc)
    const made = patch(yDoc, [
      { op: 'replace', block_id: first, markdown: '## 改成标题\n改了第一段。' },
      { op: 'delete', block_id: third },
      { op: 'insert', block_id: first, where: 'after', markdown: '紧跟着的一段。' },
      { op: 'insert', where: 'start', markdown: '最前面的一段。' },
      { op: 'insert', where: 'end', markdown: '最后面的一段。' },
    ])
    const blocks = blocksOf(readDocument(yDoc, schema).doc)
    expect(blocks.map((block) => markdownOfBlock(block.node))).toEqual([
      '最前面的一段。',
      '## 改成标题',
      '改了第一段。',
      '紧跟着的一段。',
      '第二段。',
      '最后面的一段。',
    ])
    // The block that was replaced is the heading now: what named it still names it.
    expect(idOf(blocks[1]!.node)).toBe(first)
    expect(new Set(ids(yDoc)).size).toBe(6)
    // Named: the block replaced, the block taken out, then the ones put in.
    expect(made.block_ids).toEqual([
      first,
      third,
      ...[0, 2, 3, 5].map((at) => idOf(blocks[at]!.node)),
    ])
  })

  it('puts two insertions after the same block in the order they were asked for', () => {
    const yDoc = document('开头。', '结尾。')
    const [start] = ids(yDoc)
    patch(yDoc, [
      { op: 'insert', block_id: start, markdown: '先加的。' },
      { op: 'insert', block_id: start, markdown: '后加的。' },
    ])
    expect(documentText(readDocument(yDoc, schema).doc)).toBe(
      '开头。\n\n先加的。\n\n后加的。\n\n结尾。',
    )
  })

  it('leaves the last block of a document empty rather than with nothing at all', () => {
    const yDoc = document('要删的。', '也要删的。')
    const [, last] = ids(yDoc)
    const [gone, second] = ids(yDoc)
    patch(yDoc, [
      { op: 'delete', block_id: gone },
      { op: 'replace', block_id: second, markdown: '' },
    ])
    expect(ids(yDoc)).toEqual([last])
    expect(documentText(readDocument(yDoc, schema).doc)).toBe('')
  })

  it('writes nothing when a block it was asked to change is not there any more', () => {
    const yDoc = document('第一段。', '第二段。')
    const [first] = ids(yDoc)
    const before = Y.encodeStateAsUpdate(yDoc)
    const result = outcome(() =>
      patchBlocks(
        yDoc,
        [
          { op: 'replace', block_id: first, markdown: '改了。' },
          { op: 'delete', block_id: 'blk_01HZX0GONE000000000000000' },
        ],
        context('direct'),
      ),
    )
    expect(result).toBe('block_or_version_conflict {"block_id":"blk_01HZX0GONE000000000000000"}')
    expect(Buffer.from(Y.encodeStateAsUpdate(yDoc)).equals(Buffer.from(before))).toBe(true)
    expect(documentText(readDocument(yDoc, schema).doc)).toBe('第一段。\n\n第二段。')
  })

  it('offers a patch as a suggestion that changes nothing until it is accepted', () => {
    const yDoc = document('第一段。', '第二段。')
    const [first, second] = ids(yDoc)
    const made = patch(
      yDoc,
      [
        { op: 'replace', block_id: first, markdown: '第一段，改过了。' },
        { op: 'delete', block_id: second },
        { op: 'insert', where: 'end', markdown: '新加的一段。' },
      ],
      'suggestion',
    )
    // As it stands the document is what it was.
    expect(documentText(readDocument(yDoc, schema).doc)).toBe('第一段。\n\n第二段。')
    const found = suggestionsIn(readDocument(yDoc, schema).doc).get(SUGGESTION)
    expect(found).toMatchObject({
      author_id: AUTHOR,
      insert: '第一段，改过了。新加的一段。',
      remove: '第一段。第二段。',
    })
    expect(made.block_ids).toEqual([
      first,
      second,
      ...ids(yDoc).filter((id) => id !== first && id !== second),
    ])

    Y.applyUpdate(yDoc, decide(yDoc, SUGGESTION, 'accepted').update!)
    expect(documentText(readDocument(yDoc, schema).doc)).toBe('第一段，改过了。\n\n新加的一段。')
    // The replaced block kept its id, and the paragraph proposed to go is gone.
    expect(ids(yDoc).filter((id) => id === first)).toEqual([first])
    expect(ids(yDoc).filter((id) => id === second)).toEqual([])
  })
})

describe('an update that is only a suggestion', () => {
  const live = () => {
    const yDoc = document('第一段，有这几个字。', '第二段。')
    propose(yDoc, 1, 4, '别人建议加的。', OTHER, PEER)
    return yDoc
  }

  /** Takes every suggestion mark off a passage, the way an editor withdraws a proposal. */
  const UNMARK = { suggestion_insert: null, suggestion_delete: null }

  /** What an editor sends from the document as it stands: an update carrying only what the editor did. */
  const sent = (yDoc: Y.Doc, edit: (copy: Y.Doc) => void): Uint8Array => {
    const copy = copyOf(yDoc)
    edit(copy)
    return wrote(yDoc, copy)
  }

  const allowed = (yDoc: Y.Doc, edit: (copy: Y.Doc) => void, authorId = AUTHOR) =>
    suggestionOnlyViolation(yDoc, sent(yDoc, edit), authorId, schema)

  it('passes text marked as proposed to be added or to go, under the name of whoever sent it', () => {
    const yDoc = live()
    expect(allowed(yDoc, (copy) => propose(copy, 0, 9, '补一句。'))).toBeNull()
    expect(allowed(yDoc, (copy) => proposeToGo(copy, 0, 0, 4))).toBeNull()
    // A completely empty paragraph is not a text suggestion.
    expect(
      allowed(yDoc, (copy) =>
        copy.getXmlFragment(DOCUMENT_FRAGMENT).insert(2, [new Y.XmlElement('paragraph')]),
      ),
    ).toBe('more_than_a_suggestion')
    // A paragraph whose every word is proposed is not there yet.
    const paragraph = new Y.XmlElement('paragraph')
    const words = new Y.XmlText()
    words.insert(0, '建议新增的一段。', marks(SUGGESTION_INSERT, SUGGESTION))
    paragraph.insert(0, [words])
    expect(
      allowed(yDoc, (copy) =>
        copy.getXmlFragment(DOCUMENT_FRAGMENT).insert(2, [paragraph]),
      ),
    ).toBeNull()
    // Withdrawing a proposal of one's own.
    const own = live()
    Y.applyUpdate(
      own,
      sent(own, (copy) => proposeToGo(copy, 0, 0, 4)),
    )
    expect(allowed(own, (copy) => textOf(copy, 0).format(0, 4, UNMARK))).toBeNull()
    const drafted = live()
    Y.applyUpdate(
      drafted,
      sent(drafted, (copy) => propose(copy, 0, 10, '自己加的。')),
    )
    expect(allowed(drafted, (copy) => textOf(copy, 0).delete(10, 5))).toBeNull()
    // More of the same proposal, in a second message.
    expect(allowed(drafted, (copy) => propose(copy, 0, 15, '还有。'))).toBeNull()
  })

  it('refuses a change to the text, to the structure, or to another account’s suggestion', () => {
    const yDoc = live()
    expect(allowed(yDoc, (copy) => textOf(copy, 0).insert(4, '直接改了'))).toBe(
      'more_than_a_suggestion',
    )
    expect(allowed(yDoc, (copy) => textOf(copy, 0).delete(0, 4))).toBe('more_than_a_suggestion')
    expect(allowed(yDoc, (copy) => copy.getXmlFragment(DOCUMENT_FRAGMENT).delete(1, 1))).toBe(
      'more_than_a_suggestion',
    )
    // Words that are already the document's, claimed as one's own addition.
    expect(
      allowed(yDoc, (copy) => textOf(copy, 0).format(0, 4, marks(SUGGESTION_INSERT, SUGGESTION))),
    ).toBe('more_than_a_suggestion')
    // Another account's insertion, taken out, made plain, or added to.
    expect(allowed(yDoc, (copy) => textOf(copy, 1).delete(4, 7))).toBe(
      'another_authors_suggestion_changed',
    )
    expect(allowed(yDoc, (copy) => textOf(copy, 1).format(4, 7, UNMARK))).toBe(
      'more_than_a_suggestion',
    )
    expect(
      allowed(yDoc, (copy) =>
        textOf(copy, 1).insert(11, '搭便车。', marks(SUGGESTION_INSERT, OTHER, PEER)),
      ),
    ).toBe('another_authors_suggestion_changed')
    // Another account's proposal to go, withdrawn.
    const proposed = live()
    Y.applyUpdate(
      proposed,
      sent(proposed, (copy) => proposeToGo(copy, 0, 0, 4, OTHER, PEER)),
    )
    expect(allowed(proposed, (copy) => textOf(copy, 0).format(0, 4, UNMARK))).toBe(
      'another_authors_suggestion_changed',
    )
    // A proposal under another name, or one that names no suggestion.
    expect(allowed(yDoc, (copy) => propose(copy, 0, 10, '冒名的。', SUGGESTION, PEER))).toBe(
      'suggestion_not_yours',
    )
    expect(
      allowed(yDoc, (copy) =>
        textOf(copy, 0).insert(10, '没有编号的。', { [SUGGESTION_INSERT]: { authorId: AUTHOR } }),
      ),
    ).toBe('suggestion_without_an_id')
  })

  it('refuses a suggestion that changes a format or carries one on proposed text', () => {
    const yDoc = live()
    // Formatting text that is already the document's is more than a suggestion.
    expect(
      allowed(yDoc, (copy) =>
        textOf(copy, 0).format(0, 4, { link: { href: 'https://example.test/' } }),
      ),
    ).toBe('more_than_a_suggestion')
    expect(allowed(yDoc, (copy) => textOf(copy, 0).format(0, 4, { bold: {} }))).toBe(
      'more_than_a_suggestion',
    )
    // Proposed text is plain text: a format on it is refused too.
    expect(
      allowed(yDoc, (copy) =>
        textOf(copy, 0).insert(10, '加粗', {
          ...marks(SUGGESTION_INSERT, SUGGESTION),
          bold: {},
        }),
      ),
    ).toBe('suggestion_with_formatting')
    expect(
      allowed(yDoc, (copy) =>
        textOf(copy, 0).insert(10, '带链接', {
          ...marks(SUGGESTION_INSERT, SUGGESTION),
          link: { href: 'https://example.test/' },
        }),
      ),
    ).toBe('suggestion_with_formatting')
  })

  it('refuses a suggestion that changes an attribute of a structure block', () => {
    const taskDoc = seedYDocFromProseMirror(
      schema.node('doc', null, [
        schema.node('taskList', null, [
          schema.node('taskItem', { checked: false }, [
            schema.node('paragraph', null, [schema.text('一项')]),
          ]),
        ]),
      ]),
    )
    const toggled = changeDocument(taskDoc, ({ state }) => {
      const tr = state.tr
      state.doc.descendants((node, pos) => {
        if (node.type.name !== 'taskItem') return true
        tr.setNodeMarkup(pos, undefined, { ...node.attrs, checked: true })
        return false
      })
      return tr.docChanged ? tr.doc : null
    })
    expect(suggestionOnlyViolation(taskDoc, toggled.update!, AUTHOR, schema)).toBe(
      'more_than_a_suggestion',
    )

    const codeDoc = seedYDocFromProseMirror(
      schema.node('doc', null, [
        schema.node('codeBlock', { language: 'js' }, [schema.text('x')]),
      ]),
    )
    const relanguaged = changeDocument(codeDoc, ({ state }) => {
      const tr = state.tr
      state.doc.descendants((node, pos) => {
        if (node.type.name !== 'codeBlock') return true
        tr.setNodeMarkup(pos, undefined, { ...node.attrs, language: 'ts' })
        return false
      })
      return tr.docChanged ? tr.doc : null
    })
    expect(suggestionOnlyViolation(codeDoc, relanguaged.update!, AUTHOR, schema)).toBe(
      'more_than_a_suggestion',
    )
  })

  it('reads nothing into an update it cannot read', () => {
    const yDoc = live()
    expect(suggestionOnlyViolation(yDoc, new Uint8Array([255, 1, 2, 3]), AUTHOR, schema)).toBe(
      'unreadable',
    )
  })
})

describe('suggesting structure through blocks', () => {
  it('refuses task lists, tables, dividers and empty text as suggestions', () => {
    const yDoc = document('第一段。')
    const context = {
      mode: 'suggestion' as const,
      authorId: AUTHOR,
      suggestionId: SUGGESTION,
      createdAt: AT,
    }
    for (const markdown of [
      '- [ ] 待办',
      '| 列一 | 列二 |\n| --- | --- |\n| a | b |',
      '---',
      '![图](obj:drive:spc_1:n_1)',
    ])
      expect(
        outcome(() =>
          patchBlocks(yDoc, [{ op: 'insert', where: 'end', markdown }], context, schema),
        ),
      ).toBe('invalid_params {"ops":"suggestion_text_only"}')
    // A pure text block with proposed words is still a suggestion of text.
    const made = patchBlocks(
      yDoc,
      [{ op: 'insert', where: 'end', markdown: '**建议**的一段。' }],
      context,
      schema,
    )
    expect(made.update).not.toBeNull()
    const copy = makeCopy(yDoc)
    Y.applyUpdate(copy, made.update!)
    const doc = readDocument(copy, schema).doc
    const last = blocksOf(doc).at(-1)!.node
    expect(last.textContent).toBe('建议的一段。')
    // Proposed words are plain: the formatting they were written with is not carried.
    expect(last.firstChild?.marks.map((mark) => mark.type.name)).toEqual([SUGGESTION_INSERT])
  })
})

function makeCopy(yDoc: Y.Doc): Y.Doc {
  const copy = new Y.Doc()
  Y.applyUpdate(copy, Y.encodeStateAsUpdate(yDoc))
  return copy
}
