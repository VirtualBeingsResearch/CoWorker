import { describe, expect, it } from 'vitest'
import type { ActorContext } from '../src/account.js'
import {
  InMemoryObjectGrantStore,
  PermissionService,
  canSee,
  collectActiveGrants,
  effectivePermissions,
  evaluatePermission,
  highestPermission,
  permissionImplies,
  previewByTags,
  type ObjectGrant,
  type PermissionContainer,
  type PermissionLevel,
  type SpaceMemberSnapshot,
  type SpaceSnapshot,
} from '../src/permission/index.js'

const NODE = 'im_9xK2mPqR7vLw'
const LEVELS: PermissionLevel[] = ['view', 'comment', 'suggest', 'edit', 'approve', 'admin']

function member(
  accountId: string,
  role: SpaceMemberSnapshot['role'],
  tagIds: string[],
): SpaceMemberSnapshot {
  return {
    member_id: `${accountId}@${NODE}`,
    actor: accountId,
    node_id: NODE,
    role,
    tag_ids: tagIds,
  }
}

function spaceOf(members: readonly SpaceMemberSnapshot[]): SpaceSnapshot {
  return {
    space_id: 'spc_core',
    name: 'Core Engineering Space',
    host_node_id: NODE,
    room_state_version: 7,
    deleted: false,
    owner_member_id: members[0]!.member_id,
    members_visible: true,
    tags: [],
    members,
    children: [],
  }
}

const who = (account_id: string, extra: Partial<ActorContext> = {}): ActorContext => ({
  account_id,
  home_platform_node_id: NODE,
  kind: 'human',
  ...extra,
})

/** TC-PERM-02's project: core engineers edit, partners only suggest, reviewers approve. */
const PROJECT: PermissionContainer = {
  uri: 'project:spc_core:prj_01JFK',
  access_tags: ['tag_core', 'tag_partner'],
  tag_match_mode: 'any',
  default_member_permission: 'edit',
  tag_permissions: { tag_partner: 'suggest', tag_reviewer: 'approve' },
}

const COLLECTION_URI = 'obj:doc:spc_core:col_01JFK'

const grant = (overrides: Partial<ObjectGrant>): ObjectGrant => ({
  grant_id: 'grt_01JFK00000000000000000000',
  space_id: 'spc_core',
  object_uri: COLLECTION_URI,
  principal_type: 'account',
  principal_id: 'acc_guest',
  override_mode: 'grant',
  permission: 'view',
  expires_at: null,
  created_by: 'acc_owner',
  created_at: '2026-12-11T14:32:00.000Z',
  ...overrides,
})

/** What each level in a matrix row is allowed to do. */
const allowed = (
  space: SpaceSnapshot,
  actor: ActorContext,
  container: PermissionContainer,
  grants: ObjectGrant[] = [],
  chain?: string[],
) =>
  new Set(
    LEVELS.filter((level) =>
      evaluatePermission({ actor, space, container, grants, required: level, object_chain: chain }),
    ),
  )

describe('permission levels', () => {
  it('orders the levels so each one covers those below it', () => {
    for (const [held, covers] of [
      ['view', ['view']],
      ['comment', ['view', 'comment']],
      ['suggest', ['view', 'comment', 'suggest']],
      ['edit', ['view', 'comment', 'suggest', 'edit']],
    ] as const satisfies readonly [PermissionLevel, readonly PermissionLevel[]][])
      for (const level of LEVELS)
        expect(permissionImplies(held, level), `${held} covers ${level}`).toBe(
          (covers as readonly PermissionLevel[]).includes(level),
        )
    // Reviewing is granted on its own: it lets a reviewer read and discuss, not rewrite.
    expect(permissionImplies('approve', 'approve')).toBe(true)
    expect(permissionImplies('approve', 'edit')).toBe(false)
    expect(permissionImplies('approve', 'suggest')).toBe(false)
    expect(permissionImplies('edit', 'approve')).toBe(false)
    expect(highestPermission(['view', 'approve'])).toBe('approve')
    expect(highestPermission(['suggest'])).toBe('suggest')
    expect(highestPermission([])).toBeNull()
  })
})

describe('TC-PERM-02: visibility times capability, with approve', () => {
  const space = spaceOf([
    member('acc_owner', 'owner', []),
    member('acc_partner', 'member', ['tag_partner']),
    member('acc_core', 'member', ['tag_core']),
    // A reviewer passes the visibility rule through a Tag it shares with the
    // engineers; the reviewer Tag then states what the reviewer may do.
    member('acc_reviewer', 'member', ['tag_core', 'tag_reviewer']),
    member('acc_outsider', 'member', ['tag_other']),
  ])

  it('lets a partner view, comment and suggest, and refuses edit and approve', () => {
    expect(allowed(space, who('acc_partner'), PROJECT)).toEqual(
      new Set(['view', 'comment', 'suggest']),
    )
  })

  it('lets a core engineer edit, without the right to approve', () => {
    expect(allowed(space, who('acc_core'), PROJECT)).toEqual(
      new Set(['view', 'comment', 'suggest', 'edit']),
    )
  })

  it('lets a reviewer approve, and only that', () => {
    expect(allowed(space, who('acc_reviewer'), PROJECT)).toEqual(
      new Set(['view', 'comment', 'approve']),
    )
  })

  it('does not let a Tag open a closed container merely by being named in its rule', () => {
    // Visibility comes from `access_tags`. A Tag in `tag_permissions` states a
    // capability for members who are already let in; it is not a way in.
    const reviewersOnly = spaceOf([
      member('acc_owner', 'owner', []),
      member('acc_reviewer', 'member', ['tag_reviewer']),
    ])
    expect(
      canSee({ actor: who('acc_reviewer'), space: reviewersOnly, container: PROJECT, grants: [] }),
    ).toBe(false)
  })

  it('lets an outside account in with an explicit approve grant, and for nothing else', () => {
    const grants = [grant({ object_uri: PROJECT.uri, permission: 'approve' })]
    expect(allowed(space, who('acc_guest'), PROJECT, grants)).toEqual(
      new Set(['view', 'comment', 'approve']),
    )
    // The same account without the grant is told nothing about the project.
    expect(canSee({ actor: who('acc_guest'), space, container: PROJECT, grants: [] })).toBe(false)
  })

  it('hides the project from a member who holds none of its Tags', () => {
    expect(allowed(space, who('acc_outsider'), PROJECT)).toEqual(new Set())
    expect(canSee({ actor: who('acc_outsider'), space, container: PROJECT, grants: [] })).toBe(
      false,
    )
  })

  it('gives the owner and an admin every capability', () => {
    const adminSpace = spaceOf([
      member('acc_owner', 'owner', []),
      member('acc_admin', 'admin', ['tag_other']),
    ])
    expect(allowed(adminSpace, who('acc_owner'), PROJECT)).toEqual(new Set(LEVELS))
    expect(allowed(adminSpace, who('acc_admin'), PROJECT)).toEqual(new Set(LEVELS))
  })

  it('answers the same for a human and for an agent', () => {
    for (const account of ['acc_partner', 'acc_core', 'acc_reviewer', 'acc_owner']) {
      const human = allowed(space, who(account, { kind: 'human' }), PROJECT)
      const agent = allowed(space, who(account, { kind: 'agent' }), PROJECT)
      expect(agent, account).toEqual(human)
    }
  })

  it('honours the all mode: every Tag of the rule has to be held', () => {
    const strict: PermissionContainer = {
      ...PROJECT,
      access_tags: ['tag_core', 'tag_partner'],
      tag_match_mode: 'all',
    }
    const both = spaceOf([
      ...space.members,
      member('acc_both', 'member', ['tag_core', 'tag_partner']),
    ])
    expect(canSee({ actor: who('acc_core'), space: both, container: strict, grants: [] })).toBe(
      false,
    )
    expect(canSee({ actor: who('acc_both'), space: both, container: strict, grants: [] })).toBe(
      true,
    )
  })

  it('matches an account by its full member id, never by its actor name', () => {
    // An unrelated node calls one of its actors `acc_core`. That is not the account.
    const rogue = { ...who('acc_core'), home_platform_node_id: 'im_evilNode0000' }
    expect(canSee({ actor: rogue, space, container: PROJECT, grants: [] })).toBe(false)
    expect(
      evaluatePermission({
        actor: who('acc_nobody'),
        space,
        container: PROJECT,
        grants: [],
        required: 'edit',
      }),
    ).toBe(false)
  })
})

describe('TC-PERM-03: a restrict entry and the Tag preview', () => {
  const COLLECTION: PermissionContainer = {
    uri: COLLECTION_URI,
    access_tags: [],
    tag_match_mode: 'any',
    default_member_permission: 'edit',
    tag_permissions: {},
  }
  const D1 = 'obj:doc:spc_core:doc_01JFK8'
  const D2 = 'obj:doc:spc_core:doc_01JFK9'
  const D3 = 'obj:doc:spc_core:doc_01JFKA'
  const space = spaceOf([
    member('acc_owner', 'owner', []),
    member('acc_admin', 'admin', []),
    member('acc_core', 'member', ['tag_core']),
    member('acc_other', 'member', ['tag_other']),
  ])
  const restrictCore = grant({
    grant_id: 'grt_01JFK00000000000000000001',
    object_uri: D2,
    principal_type: 'tag',
    principal_id: 'tag_core',
    override_mode: 'restrict',
    permission: 'edit',
  })

  it('keeps a member without the Tag out of the restricted document, and not out of its parent', () => {
    const grants = [restrictCore]
    expect(
      canSee({ actor: who('acc_other'), space, container: COLLECTION, grants, object_chain: [D2] }),
    ).toBe(false)
    expect(
      canSee({ actor: who('acc_other'), space, container: COLLECTION, grants, object_chain: [D1] }),
    ).toBe(true)
    expect(
      canSee({ actor: who('acc_core'), space, container: COLLECTION, grants, object_chain: [D2] }),
    ).toBe(true)
    expect(
      evaluatePermission({
        actor: who('acc_core'),
        space,
        container: COLLECTION,
        grants,
        object_chain: [D2],
        required: 'edit',
      }),
    ).toBe(true)
  })

  it('holds an admin to a restriction too, and never the owner', () => {
    const grants = [restrictCore]
    expect(
      canSee({ actor: who('acc_admin'), space, container: COLLECTION, grants, object_chain: [D2] }),
    ).toBe(false)
    expect(
      canSee({ actor: who('acc_owner'), space, container: COLLECTION, grants, object_chain: [D2] }),
    ).toBe(true)
    // An admin named on the entry is let in by it.
    const withAdmin = [
      ...grants,
      grant({
        object_uri: D2,
        principal_type: 'account',
        principal_id: 'acc_admin',
        override_mode: 'restrict',
        permission: 'view',
      }),
    ]
    expect(
      canSee({
        actor: who('acc_admin'),
        space,
        container: COLLECTION,
        grants: withAdmin,
        object_chain: [D2],
      }),
    ).toBe(true)
  })

  it('lets the Tag and an outside visitor in, each by its own explicit entry', () => {
    const grants = [
      restrictCore,
      grant({
        grant_id: 'grt_01JFK00000000000000000002',
        object_uri: D2,
        principal_id: 'acc_guest',
        override_mode: 'restrict',
        permission: 'view',
      }),
    ]
    expect(allowed(space, who('acc_guest'), COLLECTION, grants, [D2])).toEqual(new Set(['view']))
    expect(allowed(space, who('acc_core'), COLLECTION, grants, [D2])).toEqual(
      new Set(['view', 'comment', 'suggest', 'edit']),
    )
  })

  it('reads the nearest layer that has an entry, so a collection entry reaches what has none', () => {
    const collectionGrant = grant({
      object_uri: COLLECTION.uri,
      principal_id: 'acc_guest',
      permission: 'comment',
    })
    // D3 has no entry of its own: the collection's entry applies to it.
    expect(allowed(space, who('acc_guest'), COLLECTION, [collectionGrant], [D3])).toEqual(
      new Set(['view', 'comment']),
    )
    // D2's own restriction replaces what the collection would have given.
    expect(
      allowed(space, who('acc_guest'), COLLECTION, [collectionGrant, restrictCore], [D2]),
    ).toEqual(new Set())
    expect(
      collectActiveGrants([D2, COLLECTION.uri], [collectionGrant, restrictCore]).map(
        (g) => g.object_uri,
      ),
    ).toEqual([D2])
  })

  it('keeps an ancestor restrict lock intact when a child carries an explicit grant', () => {
    // D3 is a child document under restricted D2. Adding a guest view grant on D3
    // must NOT restore inherited access for regular members or admins.
    const childGrant = grant({
      grant_id: 'grt_01JFK00000000000000000099',
      object_uri: D3,
      principal_type: 'account',
      principal_id: 'acc_guest',
      override_mode: 'grant',
      permission: 'view',
    })
    const grants = [restrictCore, childGrant]
    const chain = [D3, D2]
    expect(
      canSee({
        actor: who('acc_other'),
        space,
        container: COLLECTION,
        grants,
        object_chain: chain,
      }),
    ).toBe(false)
    expect(
      canSee({
        actor: who('acc_admin'),
        space,
        container: COLLECTION,
        grants,
        object_chain: chain,
      }),
    ).toBe(false)
    expect(
      canSee({
        actor: who('acc_owner'),
        space,
        container: COLLECTION,
        grants,
        object_chain: chain,
      }),
    ).toBe(true)
    expect(
      canSee({ actor: who('acc_core'), space, container: COLLECTION, grants, object_chain: chain }),
    ).toBe(true)
    expect(allowed(space, who('acc_guest'), COLLECTION, grants, chain)).toEqual(new Set(['view']))
  })

  it('ignores an entry that ran out of time', () => {
    const expired = grant({ permission: 'edit', expires_at: '2026-12-10T00:00:00.000Z' })
    const now = Date.parse('2026-12-11T14:32:00.000Z')
    expect(
      canSee({ actor: who('acc_guest'), space, container: COLLECTION, grants: [expired], now }),
    ).toBe(false)
    const live = grant({ permission: 'view', expires_at: '2026-12-11T15:00:00.000Z' })
    expect(
      canSee({ actor: who('acc_guest'), space, container: COLLECTION, grants: [live], now }),
    ).toBe(true)
  })

  it('admits a visitor who presents the share link an entry was made for', () => {
    const shared = grant({
      grant_id: 'grt_01JFK00000000000000000003',
      principal_type: 'public_link',
      principal_id: 'sha256-abc',
      permission: 'comment',
    })
    expect(
      canSee({
        actor: who('acc_visitor', { public_links: ['sha256-abc'] }),
        space,
        container: COLLECTION,
        grants: [shared],
      }),
    ).toBe(true)
    expect(
      canSee({
        actor: who('acc_visitor', { public_links: ['sha256-other'] }),
        space,
        container: COLLECTION,
        grants: [shared],
      }),
    ).toBe(false)
  })

  it('previews exactly what a member holding those Tags later gets', () => {
    const resources = [
      { uri: PROJECT.uri, container: PROJECT },
      { uri: D2, container: COLLECTION },
    ]
    const grants = [
      restrictCore,
      grant({
        grant_id: 'grt_01JFK00000000000000000004',
        principal_id: 'acc_someone',
        permission: 'approve',
      }),
    ]
    const withRooms: SpaceSnapshot = {
      ...spaceOf(space.members),
      children: [
        {
          room_id: 'rm_general',
          host_node_id: NODE,
          name: 'General',
          kind: 'group',
          access_tags: [],
          tag_match_mode: 'any',
        },
        {
          room_id: 'rm_core',
          host_node_id: NODE,
          name: 'Core',
          kind: 'group',
          access_tags: ['tag_core'],
          tag_match_mode: 'any',
        },
      ],
    }
    const preview = previewByTags(withRooms, ['tag_fe'], resources, grants)
    expect(preview).toEqual([
      // tag_fe is not in the project's rule: the project is hidden.
      { uri: PROJECT.uri, visible: false, permissions: [] },
      // The collection is open and the document is restricted to tag_core.
      { uri: D2, visible: false, permissions: [] },
      { uri: 'obj:im:spc_core:rm_general', visible: true, permissions: ['comment'] },
      { uri: 'obj:im:spc_core:rm_core', visible: false, permissions: [] },
    ])
    // The same answer a real member with only tag_fe receives.
    const real = spaceOf([...space.members, member('acc_fe', 'member', ['tag_fe'])])
    const held = (uri: string, container: PermissionContainer) =>
      LEVELS.filter((level) =>
        effectivePermissions({
          actor: who('acc_fe'),
          space: real,
          container,
          grants,
          object_chain: [uri],
          required: level,
        }).has(level),
      )
    expect(held(D2, COLLECTION)).toEqual(preview[1]!.permissions)
    expect(held(PROJECT.uri, PROJECT)).toEqual(preview[0]!.permissions)
    // A member holding tag_core sees the restricted document; the preview agrees.
    expect(previewByTags(withRooms, ['tag_core'], resources, grants)[1]).toEqual({
      uri: D2,
      visible: true,
      permissions: ['edit'],
    })
  })
})

describe('PermissionService', () => {
  const store = new InMemoryObjectGrantStore()
  let space = spaceOf([
    member('acc_owner', 'owner', []),
    member('acc_member', 'member', ['tag_core']),
  ])
  const service = new PermissionService({
    spaces: { space: async (id) => (id === space.space_id ? space : undefined) },
    grants: store,
  })

  it('refuses with the missing action and says nothing about the object', async () => {
    await expect(
      service.require({
        actor: who('acc_member'),
        space_id: 'spc_core',
        container: PROJECT,
        required: 'approve',
      }),
    ).rejects.toMatchObject({
      code: 'permission_denied',
      details: { action: 'approve' },
    })
    await expect(
      service.require({
        actor: who('acc_member'),
        space_id: 'spc_core',
        container: PROJECT,
        required: 'edit',
      }),
    ).resolves.toBeUndefined()
  })

  it('answers a Space that is not hosted here and a deleted one without confirming either', async () => {
    await expect(
      service.evaluate({
        actor: who('acc_member'),
        space_id: 'spc_elsewhere',
        container: PROJECT,
        required: 'view',
      }),
    ).rejects.toMatchObject({ code: 'space_route_unknown' })
    space = { ...space, deleted: true }
    await expect(
      service.evaluate({
        actor: who('acc_member'),
        space_id: 'spc_core',
        container: PROJECT,
        required: 'view',
      }),
    ).rejects.toMatchObject({ code: 'not_found' })
  })

  it('drops the grants of an object together with the object', async () => {
    await store.put(
      grant({
        grant_id: 'grt_01JFK00000000000000000005',
        object_uri: 'obj:doc:spc_core:doc_gone',
        principal_id: 'acc_x',
        permission: 'edit',
      }),
    )
    expect(await store.deleteForObject('spc_core', 'obj:doc:spc_core:doc_gone')).toBe(1)
    expect(await store.list('spc_core')).toEqual([])
    expect(await store.delete('spc_core', 'grt_missing')).toBe(false)
  })
})
