import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ChannelRegistry } from '@coworker/channels'
import { CommunicationTokenRegistry, PersonStore, tr as trCore } from '@coworker/core'
import {
  CONTROL_PARTICIPANT_ID,
  InMemoryExtraTokenStore,
  OpenAIChannel,
  createRegistryExtraTokenStore,
  trOpenAiCompat as tr,
  validateTokenName,
} from '../src/index.js'

const tmpDirs: string[] = []
afterEach(() => {
  while (tmpDirs.length > 0) {
    rmSync(tmpDirs.pop()!, { recursive: true, force: true })
  }
})

function tmpDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix))
  tmpDirs.push(dir)
  return dir
}

/** A control call as `communicate` sends it: no message text, only `extra`. */
const control = (extra: Record<string, unknown>) => ({
  participant_id: 'openai:control',
  message: '',
  content: '',
  extra,
})

describe('openai:control extra-token actions', () => {
  it('issues, rotates, revokes, and lists extra tokens with localized results', async () => {
    const persisted: Array<Record<string, string>> = []
    const store = new InMemoryExtraTokenStore(
      {},
      {
        onChange: (snapshot) => {
          persisted.push(snapshot)
        },
      },
    )
    const channel = new OpenAIChannel({ extraTokens: store })

    await expect(channel.send(control({ action: 'teleport' }))).rejects.toThrow(
      tr('tool_result.communicate.openai_control_action', { action: 'teleport' }),
    )
    await expect(channel.send(control({}))).rejects.toThrow(
      tr('tool_result.communicate.openai_control_action', { action: '' }),
    )
    expect(await channel.send(control({ action: 'list' }))).toBe(
      tr('tool_result.communicate.openai_token_list_empty'),
    )

    const issued = await channel.send(control({ action: 'issue', name: 'partner' }))
    const secret = store.snapshot()['partner']!
    expect(secret).toMatch(/^[A-Za-z0-9_-]+$/)
    expect(issued).toBe(
      tr('tool_result.communicate.openai_issued', {
        name: 'partner',
        participant: 'openai:partner',
        token: secret,
        bind: tr('tool_result.communicate.openai_unbound'),
      }),
    )
    // A new token is reachable at once and listed without its secret.
    expect(channel.resolveParticipant('openai:partner')).toBe('openai:partner')
    expect(channel.knownParticipantIds()).toContain('openai:partner')
    expect(await channel.send(control({ action: 'list' }))).toBe(
      tr('tool_result.communicate.openai_token_list', { items: '- partner: openai:partner' }),
    )
    const connections = channel.listConnections()
    expect(connections.map((c) => [c.participant_id, c.kind])).toEqual([
      [CONTROL_PARTICIPANT_ID, 'openai:control'],
      ['openai:api', 'openai:token'],
      ['openai:partner', 'openai:token'],
    ])
    expect(connections[0]?.display_name).toBe(tr('channel.openai.control_name'))
    expect(connections[2]?.display_name).toBe(tr('channel.openai.token_name', { name: 'partner' }))
    expect(JSON.stringify(connections)).not.toContain(secret)

    // Duplicate and invalid names are refused; the primary and control names are reserved.
    await expect(channel.send(control({ action: 'issue', name: 'partner' }))).rejects.toThrow(
      tr('tool_result.communicate.openai_token_exists', { name: 'partner' }),
    )
    for (const bad of ['Bad Name', '1abc', 'a'.repeat(33), '']) {
      await expect(channel.send(control({ action: 'issue', name: bad }))).rejects.toThrow(
        trCore('config.api.token_name_invalid', { name: bad }),
      )
    }
    for (const reserved of ['api', 'control']) {
      await expect(channel.send(control({ action: 'issue', name: reserved }))).rejects.toThrow(
        trCore('config.api.token_name_reserved', { name: reserved }),
      )
      // The primary token cannot be rotated or revoked through the control address either.
      await expect(channel.send(control({ action: 'rotate', name: reserved }))).rejects.toThrow(
        trCore('config.api.token_name_reserved', { name: reserved }),
      )
      await expect(channel.send(control({ action: 'revoke', name: reserved }))).rejects.toThrow(
        trCore('config.api.token_name_reserved', { name: reserved }),
      )
    }

    const rotated = await channel.send(control({ action: 'rotate', name: 'partner' }))
    const next = store.snapshot()['partner']!
    expect(next).not.toBe(secret)
    expect(rotated).toBe(
      tr('tool_result.communicate.openai_rotated', {
        name: 'partner',
        participant: 'openai:partner',
        token: next,
      }),
    )

    await expect(channel.send(control({ action: 'rotate', name: 'ghost' }))).rejects.toThrow(
      tr('tool_result.communicate.openai_token_missing', { name: 'ghost' }),
    )
    await expect(channel.send(control({ action: 'revoke', name: 'ghost' }))).rejects.toThrow(
      tr('tool_result.communicate.openai_token_missing', { name: 'ghost' }),
    )
    expect(await channel.send(control({ action: 'revoke', name: 'partner' }))).toBe(
      tr('tool_result.communicate.openai_revoked', {
        name: 'partner',
        participant: 'openai:partner',
      }),
    )
    expect(store.names()).toEqual([])
    expect(channel.resolveParticipant('openai:partner')).toBeNull()
    // Every mutation published the complete snapshot for the host to persist.
    expect(persisted.map((snapshot) => Object.keys(snapshot))).toEqual([
      ['partner'],
      ['partner'],
      [],
    ])
    expect(() => validateTokenName('api')).toThrow(
      trCore('config.api.token_name_reserved', { name: 'api' }),
    )
    // Names are trimmed; anything outside the lowercase pattern is refused.
    expect(validateTokenName(' partner-1 ')).toBe('partner-1')
    expect(() => validateTokenName('Partner')).toThrow(
      trCore('config.api.token_name_invalid', { name: 'Partner' }),
    )
  })

  it('lists the control address and extra tokens that were never used', () => {
    const channel = new OpenAIChannel({
      extraTokens: new InMemoryExtraTokenStore(
        { idle: 's3cret', used: 'other' },
        { onChange: () => {} },
      ),
    })
    const listed = channel.listConnections()
    expect(listed.map((c) => c.participant_id)).toEqual([
      'openai:control',
      'openai:api',
      'openai:idle',
      'openai:used',
    ])
    expect(listed.find((c) => c.participant_id === 'openai:idle')).toMatchObject({
      active: true,
      last_sent_at: null,
      last_received_at: null,
    })
    expect(channel.capabilitiesFor('openai:control')).toEqual({
      conversation_id: false,
      attachments: false,
      extra: true,
      progress: false,
    })
    expect(channel.capabilitiesFor('openai:api').extra).toBe(true)
  })

  it('reaches issued tokens through the live communication-token registry', async () => {
    const tokens = new CommunicationTokenRegistry({
      primaryToken: 'primary-secret',
      extraTokens: { partner: 'old-partner-secret' },
    })
    const channel = new OpenAIChannel()
    // Unwired, the channel lists but refuses to hand out tokens the API would reject.
    await expect(channel.send(control({ action: 'issue', name: 'alice' }))).rejects.toThrow(
      tr('tool_result.communicate.openai_control_unavailable'),
    )
    channel.setExtraTokenStore(createRegistryExtraTokenStore(tokens))

    // A rotated token is accepted by HTTP authentication immediately; the old one is not.
    await channel.send(control({ action: 'rotate', name: 'partner' }))
    const rotated = tokens.getExtraToken('partner')!
    expect(rotated).not.toBe('old-partner-secret')
    expect(tokens.resolveTokenName(`Bearer ${rotated}`)).toEqual({ ok: true, name: 'partner' })
    expect(tokens.resolveTokenName('Bearer old-partner-secret')).toEqual({ ok: false, status: 401 })

    await channel.send(control({ action: 'issue', name: 'alice' }))
    expect(tokens.resolveTokenName(`Bearer ${tokens.getExtraToken('alice')}`)).toEqual({
      ok: true,
      name: 'alice',
    })
    await channel.send(control({ action: 'revoke', name: 'alice' }))
    expect(tokens.getExtraToken('alice')).toBeNull()
    expect(channel.resolveParticipant('openai:alice')).toBeNull()

    // Extras replaced through the admin API stay visible to the channel.
    tokens.setExtraTokens({ bob: 'bob-secret' })
    expect(channel.listConnections().map((c) => c.participant_id)).toEqual([
      'openai:control',
      'openai:api',
      'openai:bob',
    ])
    expect(await channel.send(control({ action: 'list' }))).toBe(
      tr('tool_result.communicate.openai_token_list', { items: '- bob: openai:bob' }),
    )
  })

  it('serves control actions through the registry and keeps the primary token out of reach', async () => {
    const store = new InMemoryExtraTokenStore({}, { onChange: () => {} })
    const registry = new ChannelRegistry()
    const channel = new OpenAIChannel({ extraTokens: store })
    registry.registerDescriptor(
      {
        id: 'openai',
        displayName: 'OpenAI-Compatible API',
        prefixes: ['openai:'],
        requiresKnownParticipant: true,
      },
      channel,
      { trustTier: 'builtin' },
    )
    registry.setContextFactory((id) =>
      registry.createContext(id, {
        dataDir: mkdtempSync(path.join(os.tmpdir(), 'coworker-ctx-')),
        workspaceRoot: '',
      }),
    )
    await registry.startAll(() => {})

    const result = await registry.dispatch({
      participant_id: 'openai:control',
      message: '',
      extra: { action: 'issue', name: 'zeta' },
    })
    expect(result).toContain('openai:zeta')
    expect(result).toContain(store.snapshot()['zeta']!)
    // Control takes no window: a conversation_id is dropped with the usual notice.
    const listed = await registry.dispatch({
      participant_id: 'openai:control',
      message: '',
      conversation_id: 'ignored',
      extra: { action: 'list' },
    })
    expect(listed).toContain('- zeta: openai:zeta')
    expect(listed).toContain(
      trCore('tool_result.communicate.unsupported_omitted', { fields: 'conversation_id' }),
    )
    expect((await registry.listConnections()).map((c) => c.participant_id)).toContain(
      'openai:control',
    )

    // The primary address is a plain waiter target, not the control address.
    await expect(
      registry.dispatch({
        participant_id: 'openai:api',
        message: '',
        extra: { action: 'list' },
      }),
    ).rejects.toThrow(tr('tool_result.communicate.openai_no_waiter', { participant: 'openai:api' }))
    await registry.stopAll()
  })

  it('binds an issued token to a person when asked', async () => {
    const persons = new PersonStore(path.join(tmpDir('coworker-openai-persons-'), 'persons.json'))
    const existing = persons.create({ display_name: 'Ada Lovelace' })
    const store = new InMemoryExtraTokenStore({}, { onChange: () => {} })
    const channel = new OpenAIChannel({ extraTokens: store, personStore: persons })

    // Known person_id
    await channel.send(control({ action: 'issue', name: 'ada', person_id: existing.person_id }))
    expect(persons.findByParticipant('openai:ada')?.person_id).toBe(existing.person_id)
    // A new display name creates the person; matching is case-insensitive
    const created = await channel.send(
      control({ action: 'issue', name: 'grace', person: 'Grace Hopper' }),
    )
    const grace = persons.findByParticipant('openai:grace')!
    expect(grace.display_name).toBe('Grace Hopper')
    expect(created).toContain(store.snapshot()['grace']!)
    expect(created).toContain(
      tr('tool_result.communicate.openai_bound_created', {
        name: 'Grace Hopper',
        person_id: grace.person_id,
        participant: 'openai:grace',
      }),
    )
    const attached = await channel.send(
      control({ action: 'issue', name: 'ada-work', person: 'ada lovelace' }),
    )
    expect(persons.findByParticipant('openai:ada-work')?.person_id).toBe(existing.person_id)
    expect(attached).toContain(
      tr('tool_result.communicate.openai_bound', {
        name: 'Ada Lovelace',
        person_id: existing.person_id,
        participant: 'openai:ada-work',
      }),
    )
    // An unknown person id does not block the issue: the token comes back with
    // the "person missing" note and nothing is bound.
    const missing = await channel.send(
      control({ action: 'issue', name: 'ghost', person_id: 'person_nope' }),
    )
    expect(missing).toContain(
      trCore('tool_result.persona.person_missing', { person_id: 'person_nope' }),
    )
    expect(store.has('ghost')).toBe(true)
    expect(persons.findByParticipant('openai:ghost')).toBeNull()

    // Without a persona store the token is issued unbound.
    const bare = new OpenAIChannel({
      extraTokens: new InMemoryExtraTokenStore({}, { onChange: () => {} }),
    })
    await expect(
      bare.send(control({ action: 'issue', name: 'solo', person: 'Nobody' })),
    ).resolves.toContain(tr('tool_result.communicate.openai_persona_disabled'))
  })
})
