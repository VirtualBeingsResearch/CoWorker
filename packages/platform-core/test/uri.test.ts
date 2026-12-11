import { describe, expect, it } from 'vitest'
import {
  isHostFreeUri,
  objectUri,
  parseCanonicalUri,
  parseObjectUri,
  requireCanonicalUri,
  routingHintOf,
  spaceIdOf,
  spaceUri,
  withRoutingHint,
  withoutRoutingHint,
} from '../src/uri.js'
import { PlatformError, isPlatformError } from '../src/errors.js'

const NODE = 'im_9xK2mPqR7vLw'

describe('host-free canonical URIs', () => {
  it('builds and reads back each address family', () => {
    expect(objectUri('doc', 'spc_core', 'doc_01JFK9')).toBe('obj:doc:spc_core:doc_01JFK9')
    expect(spaceUri('spc_core')).toBe('space:spc_core')
    expect(parseCanonicalUri('obj:work:spc_core:wrk_01JFL')).toEqual({
      kind: 'object',
      module: 'work',
      space_id: 'spc_core',
      object_id: 'wrk_01JFL',
    })
    expect(parseCanonicalUri('space:spc_core')).toEqual({ kind: 'space', space_id: 'spc_core' })
    expect(parseCanonicalUri('project:spc_core:prj_01JFK')).toEqual({
      kind: 'project',
      space_id: 'spc_core',
      project_id: 'prj_01JFK',
    })
    expect(parseCanonicalUri('proposal:spc_core:prop_01JFK')).toEqual({
      kind: 'proposal',
      space_id: 'spc_core',
      proposal_id: 'prop_01JFK',
    })
  })

  it('accepts exactly the four modules, in lower case', () => {
    for (const module of ['im', 'doc', 'work', 'drive'])
      expect(parseObjectUri(`obj:${module}:spc_core:x1`)).not.toBeNull()
    // Another name for a module is not an alias: it is not an address.
    for (const module of ['docs', 'wiki', 'tasks', 'files', 'im-proto', 'DOC', 'Doc', '', 'do'])
      expect(parseObjectUri(`obj:${module}:spc_core:x1`)).toBeNull()
  })

  it('refuses an id that carries anything besides its own characters', () => {
    for (const bad of [
      'obj:doc:spc_core:../../etc/passwd',
      'obj:doc:spc_core:doc:1',
      'obj:doc:spc_core:doc 1',
      'obj:doc:spc_core:doc/1',
      'obj:doc:spc_core:',
      'obj:doc::doc1',
      'obj:doc:SPC_CORE:doc1',
      'obj:doc:spc_core:doc1#',
      'obj:doc:spc_core:doc1#heading',
      'obj:doc:spc_core:doc1#blk_',
      'obj:doc:spc_core:doc1#msg_0',
      'obj:doc:spc_core:doc1#msg_12x',
      'obj:doc:spc_core',
      'obj:doc:spc_core:doc1:extra',
      'project:spc_core',
      'proposal:spc_core:p1:extra',
      'space:',
      'space:spc_core:x',
      '',
      'obj:doc:spc_core:doc1'.repeat(8),
    ])
      expect(parseCanonicalUri(bad), bad).toBeNull()
    for (const bad of [undefined, null, 42, {}]) expect(parseCanonicalUri(bad as string)).toBeNull()
  })

  it('names a Space only the way an im-proto room is named', () => {
    expect(parseCanonicalUri('space:Core')).toBeNull()
    expect(parseCanonicalUri('space:-core')).toBeNull()
    expect(parseCanonicalUri(`space:${'a'.repeat(49)}`)).toBeNull()
    expect(parseCanonicalUri(`space:${'a'.repeat(48)}`)).not.toBeNull()
  })

  it('carries no host: an IM address with a host suffix is not a canonical URI', () => {
    // `space:<id>@<host>` is an IM address. It routes; it is not what gets stored.
    expect(parseCanonicalUri(`space:spc_core@${NODE}`)).toBeNull()
    expect(parseObjectUri(`obj:doc:spc_core@${NODE}:doc1`)).toBeNull()
    expect(parseCanonicalUri('https://team-a.com/obj:doc:spc_core:doc1')).toBeNull()
    expect(isHostFreeUri(`space:spc_core@${NODE}`)).toBe(false)
    expect(isHostFreeUri('obj:doc:spc_core:doc1')).toBe(true)
  })

  it('addresses a message or a block with an anchor', () => {
    expect(parseCanonicalUri('obj:im:spc_core:rm_general#msg_142')).toMatchObject({
      module: 'im',
      object_id: 'rm_general',
      anchor: { kind: 'message', seq: 142 },
    })
    expect(parseCanonicalUri('obj:doc:spc_core:doc_01JFK9#blk_01JFLA')).toMatchObject({
      module: 'doc',
      object_id: 'doc_01JFK9',
      anchor: { kind: 'block', block_id: 'blk_01JFLA' },
    })
    expect(isHostFreeUri('obj:doc:spc_core:doc_01JFK9#blk_01JFLA')).toBe(true)
  })

  it('keeps a routing hint out of the canonical form', () => {
    const canonical = 'obj:work:spc_core:wrk_01JFL'
    const link = withRoutingHint(canonical, 'team-a.com')
    expect(link).toBe(`${canonical}?via=team-a.com`)
    expect(routingHintOf(link)).toBe('team-a.com')
    expect(withoutRoutingHint(link)).toBe(canonical)
    // The hint tells a client where to go; it is not part of the address.
    expect(isHostFreeUri(link)).toBe(false)
    expect(parseCanonicalUri(link)).toEqual(parseCanonicalUri(canonical))
    expect(routingHintOf(canonical)).toBeNull()
  })

  it('refuses to attach a hint to anything that is not canonical', () => {
    expect(() => withRoutingHint(`space:spc_core@${NODE}`, 'team-a.com')).toThrow(PlatformError)
    expect(() => withRoutingHint('obj:doc:spc_core:doc1', 'evil host')).toThrow(PlatformError)
    expect(() => withRoutingHint('obj:doc:spc_core:doc1', 'a?b')).toThrow(PlatformError)
  })

  it('rejects a non-canonical address with invalid_params naming the parameter', () => {
    try {
      requireCanonicalUri('obj:docs:spc_core:doc1', 'target_uri')
      throw new Error('should have thrown')
    } catch (error) {
      expect(isPlatformError(error)).toBe(true)
      expect((error as { code: string }).code).toBe('invalid_params')
      expect((error as { details: unknown }).details).toEqual({
        target_uri: 'not_a_canonical_uri',
      })
    }
  })

  it('finds the Space of any address', () => {
    expect(spaceIdOf('obj:drive:spc_core:drv_01JFK')).toBe('spc_core')
    expect(spaceIdOf('space:spc_core')).toBe('spc_core')
    expect(spaceIdOf('project:spc_core:prj_1?via=team-a.com')).toBe('spc_core')
    expect(spaceIdOf('proposal:spc_core:prop_1')).toBe('spc_core')
    expect(spaceIdOf('nonsense')).toBeNull()
  })
})
