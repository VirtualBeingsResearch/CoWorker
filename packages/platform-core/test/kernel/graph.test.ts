/**
 * The references between objects.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { isPlatformError } from '../../src/errors.js'
import { ObjectGraphService, mentionedObjectUris, type LinkInput } from '../../src/kernel/index.js'
import { DOC, FILE, ITEM, NICK, SPACE, openHarness, type Harness } from './harness.js'

const ELSEWHERE = 'obj:doc:elsewhere:doc_01HZX0ELSEWHERE0000000'
/** References made one after another in the same millisecond have no order among them. */
const byDirection = (edges: { direction: string; other_uri: string }[]) =>
  [...edges].sort((left, right) => left.direction.localeCompare(right.direction))

let h: Harness
beforeEach(async () => {
  h = await openHarness()
})
afterEach(async () => {
  await h.close()
})

const outcome = async (run: () => Promise<unknown>) => {
  try {
    await run()
    return 'passed'
  } catch (thrown) {
    if (!isPlatformError(thrown)) return `driver error: ${String(thrown)}`
    return thrown.details ? `${thrown.code} ${JSON.stringify(thrown.details)}` : thrown.code
  }
}

describe('the references between objects', () => {
  it('records a reference once however many times it is made', async () => {
    const graph = new ObjectGraphService(h.kernel.repos, () => new Date('2026-12-12T09:00:00.000Z'))
    const link = (context_snippet: string) => ({
      space_id: SPACE,
      source_uri: DOC,
      target_uri: ITEM,
      relation: 'implements' as const,
      context_snippet,
      created_by: NICK.account_id,
    })
    const first = await graph.link(link('文档描述了 CORE-108 的实现'))
    expect(first.created).toBe(true)
    // The same reference, in other words elsewhere in the document, is the one already there.
    expect(await graph.link(link('另见 CORE-108'))).toEqual({
      created: false,
      link_id: first.link_id,
    })
    const [edge] = await graph.graph(SPACE, DOC)
    expect(edge).toMatchObject({
      link_id: first.link_id,
      direction: 'out',
      relation: 'implements',
      other_uri: ITEM,
      // The first words it was said in are the ones kept.
      context_snippet: '文档描述了 CORE-108 的实现',
      created_by: NICK.account_id,
      created_at: '2026-12-12T09:00:00.000Z',
    })
    expect(await graph.unlink(SPACE, first.link_id)).toBe(true)
    expect(await graph.unlink(SPACE, first.link_id)).toBe(false)
    expect(await graph.graph(SPACE, DOC)).toEqual([])
  })

  it('reads a relation that has two sides from the side of the object asked about', async () => {
    await h.kernel.graph.link({
      space_id: SPACE,
      source_uri: ITEM,
      target_uri: FILE,
      relation: 'blocks',
      created_by: NICK.account_id,
    })
    await h.kernel.graph.link({
      space_id: SPACE,
      source_uri: DOC,
      target_uri: ITEM,
      relation: 'mentions',
      context_snippet: '  see\n\tCORE-108 now ',
      created_by: NICK.account_id,
    })
    expect(byDirection(await h.kernel.graph.graph(SPACE, ITEM))).toMatchObject([
      // The document mentions the item: that is a reference coming in.
      {
        direction: 'in',
        relation: 'mentions',
        other_uri: DOC,
        context_snippet: 'see CORE-108 now',
      },
      // The item blocks the file: from the item, that is `blocks`.
      { direction: 'out', relation: 'blocks', other_uri: FILE },
    ])
    expect(await h.kernel.graph.graph(SPACE, FILE)).toMatchObject([
      // From the file, the same link is read as the file being blocked.
      { direction: 'in', relation: 'blocked_by', other_uri: ITEM },
    ])
  })

  it('leaves out a reference to an object the account may not see, and the fact that it is there', async () => {
    await h.kernel.graph.link({
      space_id: SPACE,
      source_uri: DOC,
      target_uri: ITEM,
      relation: 'mentions',
      created_by: NICK.account_id,
    })
    await h.kernel.graph.link({
      space_id: SPACE,
      source_uri: DOC,
      target_uri: FILE,
      relation: 'mentions',
      created_by: NICK.account_id,
    })
    await h.kernel.graph.link({
      space_id: SPACE,
      source_uri: FILE,
      target_uri: DOC,
      relation: 'attached_to',
      created_by: NICK.account_id,
    })
    const asked: string[] = []
    const edges = await h.kernel.graph.graph(SPACE, DOC, async (uri) => {
      asked.push(uri)
      return uri !== ITEM
    })
    // Both references to the file are kept, and each object is asked about once.
    expect(byDirection(edges).map(({ other_uri, direction }) => [other_uri, direction])).toEqual([
      [FILE, 'in'],
      [FILE, 'out'],
    ])
    expect(asked.sort()).toEqual([FILE, ITEM])
    expect(await h.kernel.graph.graph(SPACE, DOC)).toHaveLength(3)
  })

  it('removes every reference that goes out of an object or leads to it', async () => {
    await h.kernel.graph.link({
      space_id: SPACE,
      source_uri: DOC,
      target_uri: ITEM,
      relation: 'mentions',
      created_by: NICK.account_id,
    })
    await h.kernel.graph.link({
      space_id: SPACE,
      source_uri: FILE,
      target_uri: DOC,
      relation: 'mentions',
      created_by: NICK.account_id,
    })
    await h.kernel.graph.link({
      space_id: SPACE,
      source_uri: FILE,
      target_uri: ITEM,
      relation: 'mentions',
      created_by: NICK.account_id,
    })
    expect(await h.kernel.graph.remove(SPACE, DOC)).toBe(2)
    expect(await h.kernel.graph.graph(SPACE, DOC)).toEqual([])
    expect(await h.kernel.graph.graph(SPACE, ITEM)).toHaveLength(1)
  })

  it('refuses a reference that is not between two objects of the one Space', async () => {
    const link = (extra: Partial<LinkInput> = {}): LinkInput => ({
      space_id: SPACE,
      source_uri: DOC,
      target_uri: ITEM,
      relation: 'mentions',
      created_by: NICK.account_id,
      ...extra,
    })
    expect(await outcome(() => h.kernel.graph.link(link({ target_uri: DOC })))).toBe(
      'invalid_params {"target_uri":"is_the_source"}',
    )
    expect(await outcome(() => h.kernel.graph.link(link({ target_uri: ELSEWHERE })))).toBe(
      'invalid_params {"target_uri":"not_in_this_space"}',
    )
    expect(await outcome(() => h.kernel.graph.link(link({ source_uri: `space:${SPACE}` })))).toBe(
      'invalid_params {"source_uri":"not_an_object_uri"}',
    )
    expect(
      await outcome(() => h.kernel.graph.link(link({ target_uri: 'https://team-a.com/doc/1' }))),
    ).toBe('invalid_params {"target_uri":"not_an_object_uri"}')
    expect(
      await outcome(() => h.kernel.graph.link(link({ target_uri: 'obj:wiki:team:page_1' }))),
    ).toBe('invalid_params {"target_uri":"not_an_object_uri"}')
    expect(await outcome(() => h.kernel.graph.graph(SPACE, ELSEWHERE))).toBe(
      'invalid_params {"uri":"not_in_this_space"}',
    )
    expect(await h.kernel.repos.links.listFrom(SPACE, DOC)).toEqual([])
  })

  it('keeps a reference without its anchor and without the host it was copied from', async () => {
    await h.kernel.graph.link({
      space_id: SPACE,
      source_uri: `${DOC}#blk_0001?via=team-a.com`,
      target_uri: `${ITEM}?via=team-b.com`,
      relation: 'relates_to',
      created_by: NICK.account_id,
    })
    const [edge] = await h.kernel.graph.graph(SPACE, `${DOC}#blk_0002`)
    expect(edge).toMatchObject({ other_uri: ITEM, relation: 'relates_to' })
    expect(JSON.stringify(edge)).not.toContain('via')
    expect(JSON.stringify(edge)).not.toContain('#')
  })
})

describe('what a text refers to', () => {
  it('finds the objects a text names, each once and as they are kept', () => {
    const text = [
      '见 obj:doc:team:doc_01HZX0DOC0000000000000#blk_0002 与',
      'obj:work:team:wrk_01HZX0ITEM00000000000（CORE-108），',
      '再见 obj:work:team:wrk_01HZX0ITEM00000000000#msg_12，分享链接',
      'obj:drive:team:drv_01HZX0FILE000000000000?via=team-a.com。',
      '不是引用：obj:wiki:team:x、obj:doc:team:。路径里有一个：',
      'https://team-a.test/obj:doc:team:y',
    ].join('\n')
    expect(mentionedObjectUris(text)).toEqual([
      'obj:doc:team:doc_01HZX0DOC0000000000000',
      'obj:work:team:wrk_01HZX0ITEM00000000000',
      'obj:drive:team:drv_01HZX0FILE000000000000',
      // An object named in the path of a web address is still named.
      'obj:doc:team:y',
    ])
    expect(mentionedObjectUris('nothing is named')).toEqual([])
  })
})
