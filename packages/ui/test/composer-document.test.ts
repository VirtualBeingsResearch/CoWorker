import { describe, expect, it } from 'vitest'
import {
  composerDocumentFromText,
  composerDocumentsEqual,
  composerDocumentTokens,
  composerDocumentToText,
  deserializeComposerDocument,
  detectComposerTrigger,
  emptyComposerDocument,
  isComposerDocumentEmpty,
  serializeComposerDocument,
  type ComposerDocument,
} from '../src/patterns/composerDocument.js'

describe('ComposerDocument', () => {
  it('handles empty and plain-text documents cleanly', () => {
    const empty = emptyComposerDocument()
    expect(isComposerDocumentEmpty(empty)).toBe(true)
    expect(composerDocumentToText(empty)).toBe('')
    expect(composerDocumentTokens(empty)).toEqual([])

    const plain = composerDocumentFromText('你好，世界\n第二行')
    expect(isComposerDocumentEmpty(plain)).toBe(false)
    expect(composerDocumentToText(plain)).toBe('你好，世界\n第二行')
    expect(composerDocumentsEqual(plain, composerDocumentFromText('你好，世界\n第二行'))).toBe(true)
    expect(composerDocumentsEqual(plain, empty)).toBe(false)
  })

  it('extracts deduplicated inline tokens and exports plain text', () => {
    const doc: ComposerDocument = {
      segments: [
        { type: 'text', text: '请 ' },
        { type: 'token', kind: 'mention', id: 'alice@n1', label: '@Alice', text: '@Alice' },
        { type: 'text', text: ' 和 ' },
        { type: 'token', kind: 'mention', id: 'everyone', label: '@所有人', text: '@所有人' },
        { type: 'text', text: ' 看看 ' },
        { type: 'token', kind: 'mention', id: 'alice@n1', label: '@Alice', text: '@Alice' },
        { type: 'token', kind: 'command', id: 'plan', label: '/plan', text: '/plan' },
      ],
    }

    expect(composerDocumentToText(doc)).toBe('请 @Alice 和 @所有人 看看 @Alice/plan')
    expect(composerDocumentTokens(doc, 'mention')).toEqual([
      { kind: 'mention', id: 'alice@n1', label: '@Alice', text: '@Alice' },
      { kind: 'mention', id: 'everyone', label: '@所有人', text: '@所有人' },
    ])
    expect(composerDocumentTokens(doc, 'command')).toEqual([
      { kind: 'command', id: 'plan', label: '/plan', text: '/plan' },
    ])
    expect(composerDocumentTokens(doc)).toHaveLength(3)
  })

  it('serializes and deserializes documents while gracefully handling legacy plain strings or corrupt JSON', () => {
    const doc: ComposerDocument = {
      segments: [
        { type: 'text', text: '找 ' },
        { type: 'token', kind: 'mention', id: 'spr_atlas', label: '@Atlas', text: '@Atlas' },
        { type: 'text', text: ' 查日志' },
      ],
    }
    const raw = serializeComposerDocument(doc)
    expect(deserializeComposerDocument(raw)).toEqual(doc)
    expect(deserializeComposerDocument('纯文本旧草稿')).toEqual(
      composerDocumentFromText('纯文本旧草稿'),
    )
    expect(deserializeComposerDocument('{not-json')).toEqual(composerDocumentFromText('{not-json'))
    expect(deserializeComposerDocument('')).toEqual(emptyComposerDocument())
    expect(deserializeComposerDocument(null)).toEqual(emptyComposerDocument())
  })
})

describe('detectComposerTrigger', () => {
  const triggers = [{ char: '@' }]

  it('detects triggers at start of input, after whitespace, and after newlines', () => {
    expect(detectComposerTrigger('@', triggers)).toEqual({ char: '@', query: '', start: 0 })
    expect(detectComposerTrigger('@ali', triggers)).toEqual({ char: '@', query: 'ali', start: 0 })
    expect(detectComposerTrigger('你好 @小助', triggers)).toEqual({
      char: '@',
      query: '小助',
      start: 3,
    })
    expect(detectComposerTrigger('第一行\n@spr', triggers)).toEqual({
      char: '@',
      query: 'spr',
      start: 4,
    })
  })

  it('ignores triggers inside words/emails or after whitespace breaks', () => {
    expect(detectComposerTrigger('alice@example.com', triggers)).toBeNull()
    expect(detectComposerTrigger('hello @alice ', triggers)).toBeNull()
    expect(detectComposerTrigger('hello @alice\nworld', triggers)).toBeNull()
    expect(detectComposerTrigger('plain text', triggers)).toBeNull()
  })
})
