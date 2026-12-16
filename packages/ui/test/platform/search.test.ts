/**
 * Looking for something across the account's Spaces: what counts as a word,
 * where the words are in what was found, in what order it is shown, and
 * which keys open it.
 */
import { describe, expect, it } from 'vitest'
import { askedOf, partsOf, shown, wordsOf, type Found } from '@coworker/ui/platform/search'
import { asksForSearch } from '@coworker/ui/platform'
import type { SearchHitView, SpaceView } from '@coworker/ui/platform/types'

const spaceOf = (space_id: string): SpaceView => ({
  uri: `space:${space_id}`,
  space_id,
  name: space_id,
  host_node_id: 'node_a',
  host_domain: 'a.test',
  role: 'member',
  enabled_modules: ['im', 'doc', 'work', 'drive'],
})

const found = (
  space_id: string,
  module: SearchHitView['module'],
  object_id: string,
  title: string,
  updated_at: string | null = null,
): Found => ({
  space: spaceOf(space_id),
  hit: { module, object_uri: `obj:${module}:${space_id}:${object_id}`, title, updated_at },
})

describe('what is typed', () => {
  it('is its words as they were typed, and nothing that is only blank', () => {
    expect(wordsOf('  多跳  PendingJoin  ')).toEqual(['多跳', 'PendingJoin'])
    expect(wordsOf('')).toEqual([])
    expect(wordsOf('   ')).toEqual([])
  })

  it('is asked of a host without the blank at either end', () => {
    expect(askedOf('  多跳 \n')).toBe('多跳')
  })
})

describe('where the words typed are in a title', () => {
  it('is each word, as it stands in the title — in its own case — and the rest around it', () => {
    expect(partsOf('修复多跳中继断链后的 PendingJoin 幂等重试异常', '多跳 pendingjoin')).toEqual([
      { text: '修复', match: false },
      { text: '多跳', match: true },
      { text: '中继断链后的 ', match: false },
      { text: 'PendingJoin', match: true },
      { text: ' 幂等重试异常', match: false },
    ])
  })

  it('is the longer word whole, where one word is part of another', () => {
    expect(partsOf('重试逻辑', '重试 重试逻辑')).toEqual([{ text: '重试逻辑', match: true }])
    expect(partsOf('core protocol', 'core')).toEqual([
      { text: 'core', match: true },
      { text: ' protocol', match: false },
    ])
  })

  it('is every time it comes up, and never twice over the same letters', () => {
    expect(partsOf('abc abc', 'abc abc')).toEqual([
      { text: 'abc', match: true },
      { text: ' ', match: false },
      { text: 'abc', match: true },
    ])
  })

  it('is nowhere when nothing was typed, and nothing at all when there is no title', () => {
    expect(partsOf('im-proto 网络规范', '')).toEqual([{ text: 'im-proto 网络规范', match: false }])
    expect(partsOf('im-proto 网络规范', '   ')).toEqual([
      { text: 'im-proto 网络规范', match: false },
    ])
    expect(partsOf('', '多跳')).toEqual([])
  })

  it('leaves what was typed as text: letters that would be markup are only letters', () => {
    expect(partsOf('<script>', '<script>')).toEqual([{ text: '<script>', match: true }])
    expect(partsOf('a & b', '&')).toEqual([
      { text: 'a ', match: false },
      { text: '&', match: true },
      { text: ' b', match: false },
    ])
  })
})

describe('the order what was found is shown in', () => {
  const from: Found[] = [
    found('spc_b', 'doc', 'd_1', 'older in b', '2026-01-01T00:00:00.000Z'),
    found('spc_c', 'work', 'w_1', 'in c'),
    found('spc_a', 'doc', 'd_2', 'in a'),
    found('spc_b', 'work', 'w_2', 'newer in b', '2026-02-01T00:00:00.000Z'),
  ]

  it('is the Space being shown first, then the others as they came — each as the host answered it', () => {
    expect(shown(from, 'spc_a').map((one) => one.hit.title)).toEqual([
      'in a',
      'older in b',
      'in c',
      'newer in b',
    ])
  })

  it('changes nothing where no Space is being shown: the same things, in a row of its own', () => {
    const again = shown(from, undefined)
    expect(again).toEqual(from)
    expect(again).not.toBe(from)
    expect(again[1]).toBe(from[1])
  })

  it('is nothing out of nothing', () => {
    expect(shown([], 'spc_a')).toEqual([])
  })

  it('shows a piece of work once: its body, a document of the same title in the same Space, is the work’s to open', () => {
    const body = found('spc_a', 'doc', 'd_9', '修复多跳中继', '2026-03-01T00:00:00.000Z')
    const work = found('spc_a', 'work', 'w_9', '修复多跳中继', '2026-03-01T00:00:00.000Z')
    const page = found('spc_a', 'doc', 'd_8', '多跳中继')
    // The host finds the body before the work, it being as new…
    expect(shown([body, work, page], 'spc_a').map((one) => one.hit.object_uri)).toEqual([
      work.hit.object_uri,
      page.hit.object_uri,
    ])
    // …and after it.
    expect(shown([work, body], undefined).map((one) => one.hit.object_uri)).toEqual([
      work.hit.object_uri,
    ])
    // A document is left out only where the work was found with it: not on its own…
    const urisOf = (ones: Found[]): string[] =>
      shown(ones, undefined).map((one) => one.hit.object_uri)
    expect(urisOf([body, page])).toEqual([body.hit.object_uri, page.hit.object_uri])
    // …not under another title…
    expect(urisOf([body, found('spc_a', 'work', 'w_7', '别的工作')])).toEqual([
      body.hit.object_uri,
      'obj:work:spc_a:w_7',
    ])
    // …and not in another Space.
    expect(urisOf([body, found('spc_b', 'work', 'w_8', '修复多跳中继')])).toEqual([
      body.hit.object_uri,
      'obj:work:spc_b:w_8',
    ])
  })
})

describe('the keys that open the search', () => {
  const pressed = (key: string, held: Partial<Parameters<typeof asksForSearch>[0]> = {}) => ({
    key,
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    defaultPrevented: false,
    ...held,
  })

  it('are ⌘K and Ctrl+K, in either case, with nothing else held', () => {
    expect(asksForSearch(pressed('k', { ctrlKey: true }))).toBe(true)
    expect(asksForSearch(pressed('k', { metaKey: true }))).toBe(true)
    expect(asksForSearch(pressed('K', { ctrlKey: true }))).toBe(true)
    expect(asksForSearch(pressed('k', { ctrlKey: true, metaKey: true }))).toBe(true)
  })

  it('are no other key, a bare K, K with Alt or Shift, or a key already taken', () => {
    expect(asksForSearch(pressed('k'))).toBe(false)
    expect(asksForSearch(pressed('j', { ctrlKey: true }))).toBe(false)
    expect(asksForSearch(pressed('k', { ctrlKey: true, altKey: true }))).toBe(false)
    expect(asksForSearch(pressed('k', { ctrlKey: true, shiftKey: true }))).toBe(false)
    expect(asksForSearch(pressed('k', { ctrlKey: true, defaultPrevented: true }))).toBe(false)
  })
})
