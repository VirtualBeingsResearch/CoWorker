/**
 * Search over everything a Space holds, answered for one account (TC-MOD-03).
 *
 * The index is asked for candidates. Who may see them is decided after, object
 * by object, and an answer says nothing about the ones the account may not.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { isPlatformError } from '../../src/errors.js'
import { searchTokens } from '../../src/tokenizer.js'
import { NICK, OTHER, OUTSIDER, SPACE, actor, openHarness, type Harness } from './harness.js'

/** The URI of the document whose id ends in `suffix`. */
const doc = (suffix: string) =>
  `obj:doc:${SPACE}:doc_01HZX0${suffix}${'0'.repeat(20 - suffix.length)}`

let h: Harness
beforeEach(async () => {
  h = await openHarness()
  const at = '2026-12-12T09:00:00.000Z'
  const write = (suffix: string, title: string, body = '', minute = 0) => {
    const uri = doc(suffix)
    const doc_id = uri.slice(uri.lastIndexOf(':') + 1)
    const text = `${title} ${body}`
    return h.kernel.repos.docs
      .putDocument({
        doc_id,
        space_id: SPACE,
        collection_id: null,
        parent_doc_id: null,
        kind: 'page',
        title,
        version: 0,
        schema_version: 1,
        plain_text_cache: text,
        search_tokens: searchTokens(text),
        sort_order: 0,
        created_by: NICK.account_id,
        updated_by: NICK.account_id,
        archived_at: null,
        created_at: at,
        updated_at: new Date(Date.parse(at) + minute * 60_000).toISOString(),
      })
      .then(() => uri)
  }
  const [open, restricted, number] = await Promise.all([
    write('OPEN', '多跳路由权限缺陷', '', 1),
    write('HIDDEN', '权限缺陷 待审阅', 'PendingJoin 幂等重试', 2),
    write('NUM', 'PendingJoin 幂等重试 CORE-108', '', 3),
  ])
  h.access.allow(NICK.account_id, open, 'view')
  h.access.allow(NICK.account_id, number, 'view')
  h.access.allow(OTHER.account_id, restricted, 'view')
})
afterEach(async () => {
  await h.close()
})

const find = (
  accountId: string,
  q: string,
  extra: { modules?: readonly ('doc' | 'work')[]; prefix_last?: boolean } = {},
) =>
  h.kernel.search
    .search(actor({ ...NICK, account_id: accountId }), {
      space_id: SPACE,
      q,
      ...extra,
    })
    .then(({ hits, total }) => ({
      hits: hits.map(({ object_uri, title }) => [object_uri, title]),
      total,
    }))

const OPEN = doc('OPEN')
const HIDDEN = doc('HIDDEN')
const NUMBER = doc('NUM')

describe('search', () => {
  it('answers with what the account may see, and says nothing of the rest', async () => {
    // The newest answer comes first, among the ones this account may see.
    expect(await find(NICK.account_id, '权限缺陷')).toEqual({
      hits: [[OPEN, '多跳路由权限缺陷']],
      total: 1,
    })
    // The other account sees the other one, and not the first.
    expect(await find(OTHER.account_id, '权限缺陷')).toEqual({
      hits: [[HIDDEN, '权限缺陷 待审阅']],
      total: 1,
    })
    // A word, a number and a word still being typed.
    expect(await find(NICK.account_id, 'PendingJoin')).toEqual({
      hits: [[NUMBER, 'PendingJoin 幂等重试 CORE-108']],
      total: 1,
    })
    expect(await find(NICK.account_id, 'CORE-108')).toEqual({
      hits: [[NUMBER, 'PendingJoin 幂等重试 CORE-108']],
      total: 1,
    })
    expect(await find(NICK.account_id, 'pen', { prefix_last: true })).toEqual({
      hits: [[NUMBER, 'PendingJoin 幂等重试 CORE-108']],
      total: 1,
    })
  })

  it('answers an account that may see nothing with nothing, and counts nothing', async () => {
    // An outsider is not told that anything is there, not even how much is.
    expect(await find(OUTSIDER.account_id, '权限缺陷')).toEqual({ hits: [], total: 0 })
    expect(await find(OUTSIDER.account_id, 'PendingJoin')).toEqual({ hits: [], total: 0 })
  })

  it('asks only the modules named, and in the order the index ranks them', async () => {
    expect(await find(NICK.account_id, 'PendingJoin', { modules: ['work'] })).toEqual({
      hits: [],
      total: 0,
    })
    // Both documents this account may see match `幂等`; the newer one comes first.
    expect(await find(NICK.account_id, '幂等')).toEqual({
      hits: [[NUMBER, 'PendingJoin 幂等重试 CORE-108']],
      total: 1,
    })
  })

  it('keeps to the number asked for, after leaving out what may not be seen', async () => {
    const answer = await h.kernel.search.search(actor(NICK), {
      space_id: SPACE,
      q: '幂等 pendingjoin',
      limit: 1,
    })
    expect(answer.hits).toHaveLength(1)
    expect(answer.hits[0]!.object_uri).toBe(NUMBER)
  })

  it('finds nothing for words that gave nothing to look for, and refuses what is not a search', async () => {
    // An empty search is not every object.
    for (const empty of [
      { space_id: SPACE, q: '' },
      { space_id: SPACE, q: '!!!' },
    ])
      expect(await h.kernel.search.search(actor(NICK), empty)).toEqual({ hits: [], total: 0 })
    for (const [request, parameter, reason] of [
      [{ space_id: 'not a space', q: 'x', limit: 1 }, 'space_id', 'not_a_space_id'],
      [{ space_id: SPACE, q: 1, limit: 1 }, 'q', 'not_text'],
      [{ space_id: SPACE, q: 'x', limit: 0 }, 'limit', 'not_a_number'],
      [{ space_id: SPACE, q: 'x'.repeat(501), limit: 1 }, 'q', 'too_long'],
    ] as const) {
      const thrown = await h.kernel.search
        .search(actor(NICK), request as never)
        .catch((error: unknown) => error)
      expect(isPlatformError(thrown) && [thrown.code, thrown.details]).toEqual([
        'invalid_params',
        { [parameter]: reason },
      ])
    }
  })
})
