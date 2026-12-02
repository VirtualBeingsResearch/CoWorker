import { describe, expect, it } from 'vitest'
import {
  canonicalEntityId,
  edgeMatchesTimeWindow,
  InMemoryMemoryStore,
  parseRelationString,
} from '../src/index.js'

describe('parseRelationString', () => {
  it('parses the pipe form as an add and a leading bang as an invalidate', () => {
    expect(parseRelationString(' Xiao Wang | follows | payments refactor ')).toEqual({
      subject: 'Xiao Wang',
      predicate: 'follows',
      object: 'payments refactor',
      op: 'add',
    })
    expect(parseRelationString('! 小王 | 负责 | 旧缓存改造')).toEqual({
      subject: '小王',
      predicate: '负责',
      object: '旧缓存改造',
      op: 'invalidate',
    })
  })

  it('tolerates ASCII and Unicode arrows when no pipe is present', () => {
    expect(parseRelationString('小王 -> 跟进 -> 支付重构项目')).toEqual({
      subject: '小王',
      predicate: '跟进',
      object: '支付重构项目',
      op: 'add',
    })
    expect(parseRelationString('小王 → 跟进 → 支付重构项目')).toEqual({
      subject: '小王',
      predicate: '跟进',
      object: '支付重构项目',
      op: 'add',
    })
    expect(parseRelationString('!小王 → 跟进 → 支付重构项目')?.op).toBe('invalidate')
  })

  it('rejects malformed, empty, and half-empty relations instead of throwing', () => {
    for (const raw of [
      '',
      '   ',
      '!',
      'no separator here',
      '小王 | 跟进',
      '小王 | 跟进 | 支付重构项目 | extra',
      '小王 || 支付重构项目',
      ' | 跟进 | 支付重构项目',
      '小王 | 跟进 | ',
      '小王 ->  -> 支付重构项目',
    ]) {
      expect(parseRelationString(raw), raw).toBeNull()
    }
    expect(parseRelationString(undefined as unknown as string)).toBeNull()
  })
})

describe('canonicalEntityId', () => {
  it('normalizes case, surrounding whitespace, and Unicode compatibility forms', () => {
    expect(canonicalEntityId('  Payments Refactor  ')).toBe(canonicalEntityId('payments refactor'))
    expect(canonicalEntityId('ＡＢＣ project')).toBe(canonicalEntityId('abc project'))
  })

  it('keeps a readable Latin slug and a stable digest for CJK names', () => {
    const latin = canonicalEntityId('Payments Refactor')
    expect(latin).toMatch(/^ent_payments_refactor_[0-9a-f]{8}$/)
    const cjk = canonicalEntityId('支付重构项目')
    expect(cjk).toMatch(/^ent_[0-9a-f]{12}$/)
    expect(canonicalEntityId('支付重构项目')).toBe(cjk)
    expect(canonicalEntityId('支付重构')).not.toBe(cjk)
  })

  it('keeps names that slugify alike distinct and returns empty for empty names', () => {
    expect(canonicalEntityId('a b')).not.toBe(canonicalEntityId('a-b'))
    expect(canonicalEntityId('a.b')).not.toBe(canonicalEntityId('a b'))
    expect(canonicalEntityId('   ')).toBe('')
    expect(canonicalEntityId('')).toBe('')
  })
})

describe('edgeMatchesTimeWindow', () => {
  const active = { valid_from: '2026-05-01T00:00:00.000Z', valid_to: null }
  const historical = {
    valid_from: '2026-01-01T00:00:00.000Z',
    valid_to: '2026-03-01T00:00:00.000Z',
  }

  it('matches active edges only when no window is given', () => {
    expect(edgeMatchesTimeWindow(active)).toBe(true)
    expect(edgeMatchesTimeWindow(historical)).toBe(false)
  })

  it('matches interval overlap when a start or end is provided', () => {
    expect(
      edgeMatchesTimeWindow(historical, '2026-02-01T00:00:00.000Z', '2026-04-01T00:00:00.000Z'),
    ).toBe(true)
    expect(
      edgeMatchesTimeWindow(historical, '2025-12-01T00:00:00.000Z', '2026-01-15T00:00:00.000Z'),
    ).toBe(true)
    expect(
      edgeMatchesTimeWindow(historical, '2026-03-01T00:00:00.000Z', '2026-04-01T00:00:00.000Z'),
    ).toBe(true)
    expect(
      edgeMatchesTimeWindow(historical, '2026-04-01T00:00:00.000Z', '2026-05-01T00:00:00.000Z'),
    ).toBe(false)
    expect(
      edgeMatchesTimeWindow(active, '2026-01-01T00:00:00.000Z', '2026-02-01T00:00:00.000Z'),
    ).toBe(false)
  })
})

describe('InMemoryMemoryStore temporal graph', () => {
  it('walks two hops from a name seed, hydrates memory ids, and honours windows', async () => {
    const store = new InMemoryMemoryStore()
    await store.init()
    await store.applyRelations(
      'agent',
      [
        { subject: '小王', predicate: '跟进', object: '支付重构项目', op: 'add' },
        { subject: '支付重构项目', predicate: '依赖', object: 'Redis 集群', op: 'add' },
      ],
      { sourceMemoryId: 'mem_882', now: '2026-05-10T00:00:00.000Z' },
    )

    const result = await store.queryGraph({
      owners: ['agent'],
      query: '小王跟进的项目是否受缓存影响',
      maxHops: 2,
      maxEdges: 10,
    })
    expect(result.edges.map((edge) => `${edge.subject_name}->${edge.object_name}`)).toEqual(
      expect.arrayContaining(['小王->支付重构项目', '支付重构项目->Redis 集群']),
    )
    expect(result.memoryIds).toEqual(['mem_882'])

    const oneHop = await store.queryGraph({
      owners: ['agent'],
      query: '小王跟进的项目是否受缓存影响',
      maxHops: 1,
    })
    expect(oneHop.edges.map((edge) => edge.object_name)).toEqual(['支付重构项目'])

    await store.applyRelations(
      'agent',
      [{ subject: '小王', predicate: '跟进', object: '支付重构项目', op: 'invalidate' }],
      { now: '2026-06-01T00:00:00.000Z' },
    )
    expect(
      (
        await store.queryGraph({
          owners: ['agent'],
          query: '小王跟进的项目是否受缓存影响',
        })
      ).edges.map((edge) => edge.object_name),
    ).not.toContain('支付重构项目')
    const historical = await store.queryGraph({
      owners: ['agent'],
      query: '小王跟进的项目是否受缓存影响',
      start: '2026-01-01T00:00:00.000Z',
      end: '2026-05-31T00:00:00.000Z',
    })
    expect(historical.edges.map((edge) => edge.object_name)).toContain('支付重构项目')

    const otherOwner = await store.queryGraph({
      owners: ['sprite:scout'],
      query: '小王跟进的项目是否受缓存影响',
    })
    expect(otherOwner).toEqual({ edges: [], memoryIds: [] })
  })

  it('seeds from explicit memory ids and ignores another owner', async () => {
    const store = new InMemoryMemoryStore()
    await store.init()
    await store.applyRelations(
      'agent',
      [{ subject: 'Alpha', predicate: 'owns', object: 'Beta', op: 'add' }],
      { sourceMemoryId: 'main-memory' },
    )
    await store.applyRelations(
      'sprite:scout',
      [{ subject: 'Gamma', predicate: 'owns', object: 'Delta', op: 'add' }],
      { sourceMemoryId: 'sprite-memory' },
    )

    const seeded = await store.queryGraph({
      owners: ['agent'],
      query: 'unrelated words',
      seedMemoryIds: ['main-memory'],
      maxHops: 1,
    })
    expect(seeded.edges.map((edge) => edge.object_name)).toEqual(['Beta'])

    const isolated = await store.queryGraph({
      owners: ['sprite:scout'],
      query: 'Alpha Beta',
      seedMemoryIds: ['sprite-memory'],
      maxHops: 2,
    })
    expect(isolated.edges.map((edge) => edge.object_name)).toEqual(['Delta'])

    const crossSeeded = await store.queryGraph({
      owners: ['sprite:scout'],
      query: 'Alpha Beta',
      seedMemoryIds: ['main-memory'],
      maxHops: 2,
    })
    expect(crossSeeded).toEqual({ edges: [], memoryIds: [] })
  })
})
