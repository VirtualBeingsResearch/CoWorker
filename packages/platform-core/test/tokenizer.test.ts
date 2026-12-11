import { describe, expect, it } from 'vitest'
import { searchTokens, tokenize } from '../src/tokenizer.js'

// A term is only ever `[a-z0-9]+` or two CJK characters, so neither store's
// text search engine can split it again and a query built from terms needs no
// escaping. This is the invariant both stores depend on.
const TERM =
  /^(?:[a-z0-9]+|[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]{2})$/u

describe('CJK bigram tokenizer', () => {
  it('cuts a Chinese text into a sliding window of 2-grams', () => {
    expect(tokenize('多跳路由权限缺陷')).toEqual([
      '多跳',
      '跳路',
      '路由',
      '由权',
      '权限',
      '限缺',
      '缺陷',
    ])
  })

  it('keeps a lone character as a 1-gram', () => {
    expect(tokenize('猫')).toEqual(['猫'])
    expect(tokenize('A猫B')).toEqual(['a', '猫', 'b'])
  })

  it('does not bridge a Chinese run and the word next to it', () => {
    expect(tokenize('多跳路由权限缺陷PendingJoin幂等重试')).toEqual([
      '多跳',
      '跳路',
      '路由',
      '由权',
      '权限',
      '限缺',
      '缺陷',
      'pendingjoin',
      '幂等',
      '等重',
      '重试',
    ])
  })

  it('keeps an English word, lowercased, and does not split it further', () => {
    expect(tokenize('PendingJoin Idempotent Retry')).toEqual(['pendingjoin', 'idempotent', 'retry'])
    expect(tokenize('Café')).toEqual(['café'])
  })

  it('keeps an identifier such as CORE-108 whole as well as in parts', () => {
    expect(tokenize('CORE-108')).toEqual(['core', '108', 'core108'])
    expect(tokenize('#CORE-108')).toEqual(['core', '108', 'core108'])
    expect(tokenize('doc_01JFK9')).toEqual(['doc', '01jfk9', 'doc01jfk9'])
    expect(tokenize('v1.2.3')).toEqual(['v1', '2', '3', 'v123'])
  })

  it('does not join across whitespace or at a dangling separator', () => {
    expect(tokenize('core- 108')).toEqual(['core', '108'])
    expect(tokenize('core-')).toEqual(['core'])
    expect(tokenize('x--y')).toEqual(['x', 'y'])
    expect(tokenize('a/b c-d')).toEqual(['a', 'b', 'ab', 'c', 'd', 'cd'])
  })

  it('reads full-width and half-width forms as the same text', () => {
    expect(tokenize('ＣＯＲＥ－１０８')).toEqual(tokenize('CORE-108'))
  })

  it('emits only terms both engines treat as one', () => {
    for (const text of [
      '多跳路由权限缺陷',
      'PendingJoin 幂等重试',
      'CORE-108 / obj:doc:spc_01JFK:doc_01JFK9 (v14) [x](javascript:alert(1))',
      'こんにちは 世界 안녕하세요',
      'a-b_c.d/e#f',
    ])
      for (const term of tokenize(text)) expect(term, term).toMatch(TERM)
  })

  it('writes each term once, in order of first appearance', () => {
    expect(searchTokens('权限 权限缺陷 multi-hop multi-hop')).toBe(
      '权限 限缺 缺陷 multi hop multihop',
    )
    expect(searchTokens('')).toBe('')
    expect(searchTokens('!!! ???')).toBe('')
  })

  it('finds a two-character word that an FTS5 trigram index would miss', () => {
    const indexed = new Set(tokenize('多跳路由权限缺陷'))
    for (const query of ['权限', '缺陷', '路由', '跳路'])
      expect(
        tokenize(query).every((term) => indexed.has(term)),
        query,
      ).toBe(true)
    expect(tokenize('多跳路由').every((term) => indexed.has(term))).toBe(true)
  })
})
