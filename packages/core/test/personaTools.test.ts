import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { tr } from '@coworker/i18n'
import { afterEach, describe, expect, it } from 'vitest'
import {
  configureLogging,
  createPersonaTools,
  PersonStore,
  resetLogging,
  ToolRegistry,
} from '../src/index.js'
import type { Tool } from '../src/tools/registry.js'

const dirs: string[] = []

function tempFile(name = 'persons.json'): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'coworker-persona-'))
  dirs.push(dir)
  return path.join(dir, 'nested', name)
}

/**
 * Captures what the runtime logger writes to the console at `info` and above.
 * The returned function yields the lines without their time stamp and scope,
 * and cuts the parse error, whose wording follows the Node version.
 */
function captureLogs(): () => string[] {
  const lines: string[] = []
  configureLogging({
    consoleLevel: 'info',
    colorize: false,
    writeConsole: (line) => lines.push(line),
  })
  return () =>
    lines.map((line) =>
      line
        .replace(/^\d\d:\d\d:\d\d \| (\w+)\s+\| \[core\.persona\] /, '$1 ')
        .replace(/(persons\.json): .*$/, '$1'),
    )
}

function isError(out: unknown): boolean {
  return typeof out === 'string' ? false : (out as { is_error?: boolean }).is_error === true
}

/** A person with an address for every conversation and one specific address. */
function personWithAddresses(store: PersonStore, participant: string) {
  const { person } = store.bind({
    participantId: participant,
    name: 'Lin',
    note: 'Likes concise updates',
  })
  store.bind({ participantId: participant, conversationId: 'chat-1', personId: person.person_id })
  return person
}

/** The persona tool, invoked the way the agent loop does (failures come back as errors). */
function personaTool(store: PersonStore) {
  const [tool] = createPersonaTools(store)
  const registry = new ToolRegistry()
  registry.register(tool!)
  return {
    tool: tool as Tool,
    run: async (args: Record<string, unknown>) => {
      const result = await registry.invoke('tc', 'persona', args)
      return { content: result.content, is_error: result.is_error }
    },
  }
}

afterEach(() => {
  resetLogging()
  while (dirs.length > 0) {
    const dir = dirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe('PersonStore keeps persons consistent (T8)', () => {
  it('warns and starts empty when the persons file is corrupted', () => {
    const logLines = captureLogs()
    const file = tempFile()
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, '{not json', 'utf8')

    const store = new PersonStore(file)

    expect(store.list()).toEqual([])
    expect(logLines()).toEqual([`WARNING Failed to load persons from ${path.resolve(file)}`])
    // The corrupted file is left as it was, for the owner to look at.
    expect(readFileSync(file, 'utf8')).toBe('{not json')
  })
  it('writes the file atomically and leaves no temporary files behind', () => {
    const file = tempFile()
    const store = new PersonStore(file)
    const { person } = store.bind({ participantId: 'tg:1', name: 'Lin' })
    store.addNote(person.person_id, 'Lives in Osaka')

    // The directory did not exist before and was created on the way.
    const dir = path.dirname(file)
    expect(readdirSync(dir)).toEqual(['persons.json'])
    const saved = JSON.parse(readFileSync(file, 'utf8')) as { persons: Array<{ notes: string[] }> }
    expect(saved.persons[0]?.notes).toEqual(['Lives in Osaka'])
    expect(new PersonStore(file).get(person.person_id)?.notes).toEqual(['Lives in Osaka'])
  })

  it('adds a note once, however often it is repeated', () => {
    const store = new PersonStore(null)
    const { person } = store.bind({ participantId: 'tg:1', name: 'Lin' })
    const id = person.person_id

    expect(store.addNote(id, 'Prefers email')).toBe(true)
    expect(store.addNote(id, '  Prefers email  ')).toBe(true)
    expect(store.addNote(id, '   ')).toBe(true)
    expect(store.get(id)?.notes).toEqual(['Prefers email'])

    // Repeating a note through bind does not duplicate it either.
    store.bind({ participantId: 'tg:2', personId: id, note: 'Prefers email' })
    expect(store.get(id)?.notes).toEqual(['Prefers email'])
    expect(store.addNote('ghost', 'x')).toBe(false)
  })

  it('removes a note and tolerates one the person never had', () => {
    const store = new PersonStore(null)
    const { person } = store.bind({ participantId: 'tg:1', name: 'Lin' })
    store.addNote(person.person_id, 'Prefers email')

    expect(store.removeNote(person.person_id, 'Prefers email')).toBe(true)
    expect(store.get(person.person_id)?.notes).toEqual([])
    expect(store.removeNote(person.person_id, 'Prefers email')).toBe(true)
    expect(store.removeNote('ghost', 'x')).toBe(false)
  })

  it('refuses to bind to a person id that does not exist', () => {
    const store = new PersonStore(null)
    expect(() =>
      store.bind({ participantId: 'tg:1', personId: 'person_nope', name: 'Lin' }),
    ).toThrow(tr('tool_result.persona.person_missing', { person_id: 'person_nope' }))
    // Nothing was created on the way.
    expect(store.list()).toEqual([])

    // Without an id a new person is still created for the address.
    expect(store.bind({ participantId: 'tg:1', name: 'Lin' }).created).toBe(true)
  })

  it('unbinds only the address matching the conversation', () => {
    const store = new PersonStore(null)
    const person = personWithAddresses(store, 'tg:lin')
    const id = person.person_id
    expect(store.get(id)?.aliases.map((a) => a.conversation_id)).toEqual([null, 'chat-1'])

    // Without a conversation only the address for every conversation is removed.
    expect(store.unbind(id, 'tg:lin')).toBe(true)
    expect(store.get(id)?.aliases.map((a) => a.conversation_id)).toEqual(['chat-1'])
    expect(store.unbind(id, 'tg:lin')).toBe(false)

    // With a conversation, an address of that conversation or of any matches.
    store.bind({ participantId: 'wx:lin', personId: id })
    store.bind({ participantId: 'wx:lin', conversationId: 'chat-1', personId: id })
    expect(store.unbind(id, 'wx:lin', 'chat-9')).toBe(true)
    expect(store.get(id)?.aliases.map((a) => a.participant_id)).toEqual(['tg:lin', 'wx:lin'])
    expect(store.unbind(id, 'wx:lin', 'chat-1')).toBe(true)
    expect(store.get(id)?.aliases.map((a) => a.participant_id)).toEqual(['tg:lin'])
  })
})

describe('persona tool: notes (T8)', () => {
  it('adds several notes in one call, as a list or a single string, skipping repeats', async () => {
    const store = new PersonStore(null)
    const { person } = store.bind({ participantId: 'tg:1', name: 'Lin' })
    const { run } = personaTool(store)
    const id = person.person_id

    const added = await run({
      action: 'note',
      person_id: id,
      notes: ['Likes tea', 'Lives in Osaka', ''],
    })
    expect(added).toEqual({
      content: tr('tool_result.persona.note_added', { name: 'Lin', person_id: id, count: 2 }),
      is_error: false,
    })
    expect(store.get(id)?.notes).toEqual(['Likes tea', 'Lives in Osaka'])

    const asText = await run({ action: 'note', person_id: id, notes: 'Likes tea' })
    expect(asText.content).toBe(
      tr('tool_result.persona.note_added', { name: 'Lin', person_id: id, count: 1 }),
    )
    expect(store.get(id)?.notes).toEqual(['Likes tea', 'Lives in Osaka'])

    // `note` remains the single-note spelling.
    await run({ action: 'note', person_id: id, note: 'Rides a bike' })
    expect(store.get(id)?.notes).toEqual(['Likes tea', 'Lives in Osaka', 'Rides a bike'])
  })

  it('writes nothing when one note spans several lines', async () => {
    const store = new PersonStore(null)
    const { person } = store.bind({ participantId: 'tg:1', name: 'Lin' })
    const { run } = personaTool(store)

    const out = await run({
      action: 'note',
      person_id: person.person_id,
      notes: ['Fine', 'Not\nfine'],
    })
    expect(out).toEqual({
      content: tr('tools.framework.execution_error', {
        error: tr('tool_result.persona.note_must_be_single_line'),
      }),
      is_error: true,
    })
    expect(store.get(person.person_id)?.notes).toEqual([])

    const bind = await run({
      action: 'bind',
      participant_id: 'tg:2',
      person_id: person.person_id,
      note: 'a\r\nb',
    })
    expect(isError(bind)).toBe(true)
    expect(bind.content).toContain(tr('tool_result.persona.note_must_be_single_line'))
    expect(store.get(person.person_id)?.aliases).toHaveLength(1)
  })

  it('removes the listed notes with remove=true', async () => {
    const store = new PersonStore(null)
    const { person } = store.bind({ participantId: 'tg:1', name: 'Lin' })
    store.addNote(person.person_id, 'Likes tea')
    store.addNote(person.person_id, 'Lives in Osaka')
    const { run } = personaTool(store)

    const removed = await run({
      action: 'note',
      person_id: person.person_id,
      notes: ['Likes tea', 'Never had this one'],
      remove: true,
    })
    expect(removed).toEqual({
      content: tr('tool_result.persona.note_removed', {
        name: 'Lin',
        person_id: person.person_id,
        count: 2,
      }),
      is_error: false,
    })
    expect(store.get(person.person_id)?.notes).toEqual(['Lives in Osaka'])
  })

  it('reports a missing note, person or id', async () => {
    const store = new PersonStore(null)
    const { run } = personaTool(store)

    const cases: Array<[args: Record<string, unknown>, content: string]> = [
      [{ action: 'note' }, tr('tool_result.persona.note_needs_person')],
      [{ action: 'note', person_id: 'p', notes: [] }, tr('tool_result.persona.note_needs_content')],
      [{ action: 'note', person_id: 'p' }, tr('tool_result.persona.note_needs_content')],
      [
        { action: 'note', person_id: 'p', notes: ['x'] },
        tr('tool_result.persona.person_missing', { person_id: 'p' }),
      ],
      [{ action: 'explode' }, tr('tool_result.common.unknown_action', { action: 'explode' })],
      [{ action: '' }, tr('tool_result.common.unknown_action', { action: '' })],
    ]
    for (const [args, content] of cases) {
      const out = await run(args)
      expect(out.is_error, JSON.stringify(args)).toBe(true)
      expect(out.content, JSON.stringify(args)).toContain(content)
    }
  })
})

describe('persona tool: merge (T8)', () => {
  it('merges a duplicate person into the one to keep', async () => {
    const store = new PersonStore(null)
    const keep = store.create({ display_name: 'Lin', notes: ['Likes tea'] })
    // A person created by bind alone is named after its first address.
    const drop = store.bind({ participantId: 'tg:lin', note: 'Lives in Osaka' }).person
    store.bind({ participantId: 'wx:lin', personId: keep.person_id })
    const { run } = personaTool(store)

    const out = await run({
      action: 'merge',
      keep_person_id: keep.person_id,
      drop_person_id: drop.person_id,
    })
    expect(out).toEqual({
      content: tr('tool_result.persona.merge_done', {
        drop_name: 'tg:lin',
        drop_id: drop.person_id,
        keep_name: 'Lin',
        keep_id: keep.person_id,
      }),
      is_error: false,
    })
    const merged = store.get(keep.person_id)
    expect(merged?.aliases.map((a) => a.participant_id).sort()).toEqual(['tg:lin', 'wx:lin'])
    expect(merged?.notes).toEqual(['Likes tea', 'Lives in Osaka'])
    expect(store.get(drop.person_id)).toBeNull()
  })

  it('needs both ids, which must name two different existing persons', async () => {
    const store = new PersonStore(null)
    const keep = store.create({ display_name: 'Lin' })
    const { run } = personaTool(store)
    const cases: Array<[args: Record<string, unknown>, content: string]> = [
      [{ action: 'merge' }, tr('tool_result.persona.merge_needs_both')],
      [
        { action: 'merge', keep_person_id: keep.person_id },
        tr('tool_result.persona.merge_needs_both'),
      ],
      [
        { action: 'merge', keep_person_id: keep.person_id, drop_person_id: 'ghost' },
        tr('tool_result.persona.merge_invalid'),
      ],
      [
        { action: 'merge', keep_person_id: keep.person_id, drop_person_id: keep.person_id },
        tr('tool_result.persona.merge_invalid'),
      ],
    ]
    for (const [args, content] of cases) {
      const out = await run(args)
      expect(out.is_error, JSON.stringify(args)).toBe(true)
      expect(out.content).toContain(content)
    }
    expect(store.list()).toHaveLength(1)
  })
})

describe('persona tool: bind and unbind (T8)', () => {
  it('binds to a known person and refuses an unknown id', async () => {
    const store = new PersonStore(null)
    const lin = store.create({ display_name: 'Lin' })
    const { run } = personaTool(store)

    const attached = await run({
      action: 'bind',
      participant_id: 'tg:lin',
      person_id: lin.person_id,
      note: 'Prefers email',
    })
    expect(attached).toEqual({
      content: tr('tool_result.persona.bind_attached', {
        participant_id: 'tg:lin',
        name: 'Lin',
        person_id: lin.person_id,
      }),
      is_error: false,
    })

    const unknown = await run({
      action: 'bind',
      participant_id: 'tg:other',
      person_id: 'person_nope',
    })
    expect(unknown).toEqual({
      content: tr('tools.framework.execution_error', {
        error: tr('tool_result.persona.person_missing', { person_id: 'person_nope' }),
      }),
      is_error: true,
    })
    // No person and no address were created for the refused call.
    expect(store.list()).toHaveLength(1)
    expect(store.get(lin.person_id)?.aliases).toHaveLength(1)

    const created = await run({
      action: 'bind',
      participant_id: 'wx:new',
      name: 'New',
      note: ' Likes tea ',
    })
    expect(created.content).toBe(
      tr('tool_result.persona.bind_created', {
        name: 'New',
        person_id: store.findByParticipant('wx:new')!.person_id,
        participant_id: 'wx:new',
      }),
    )
  })

  it('unbinds only the address of the given conversation', async () => {
    const store = new PersonStore(null)
    const person = personWithAddresses(store, 'tg:lin')
    const { run } = personaTool(store)

    const out = await run({
      action: 'unbind',
      person_id: person.person_id,
      participant_id: 'tg:lin',
      conversation_id: 'chat-1',
    })
    expect(out).toEqual({
      content: tr('tool_result.persona.unbound', {
        name: 'Lin',
        person_id: person.person_id,
        participant_id: 'tg:lin',
      }),
      is_error: false,
    })
    // The address for every conversation is still there.
    expect(store.get(person.person_id)?.aliases.map((a) => a.conversation_id)).toEqual([null])

    const none = await run({
      action: 'unbind',
      person_id: person.person_id,
      participant_id: 'tg:lin',
      conversation_id: 'chat-7',
    })
    expect(none.is_error).toBe(false)
    const missing = await run({
      action: 'unbind',
      person_id: person.person_id,
      participant_id: 'tg:nobody',
    })
    expect(missing).toEqual({
      content: tr('tools.framework.execution_error', {
        error: tr('tool_result.persona.unbind_not_found', { participant_id: 'tg:nobody' }),
      }),
      is_error: true,
    })
  })

  it('exposes the merge and note parameters in its schema', () => {
    const store = new PersonStore(null)
    const properties = personaTool(store).tool.definition.parameters['properties'] as Record<
      string,
      Record<string, unknown>
    >
    expect(Object.keys(properties)).toEqual([
      'action',
      'participant_id',
      'conversation_id',
      'person_id',
      'name',
      'note',
      'notes',
      'remove',
      'keep_person_id',
      'drop_person_id',
    ])
    expect(properties['action']?.['enum']).toEqual([
      'bind',
      'card',
      'note',
      'unbind',
      'delete',
      'merge',
      'list',
    ])
    expect(properties['notes']?.['items']).toEqual({ type: 'string' })
  })
})

describe('persona tool: card (T8)', () => {
  it('shows the notes and addresses the tool recorded', async () => {
    const file = tempFile()
    const store = new PersonStore(file)
    const { run } = personaTool(store)
    const created = await run({ action: 'bind', participant_id: 'tg:lin', name: 'Lin' })
    const id = store.findByParticipant('tg:lin')!.person_id
    expect(created.is_error).toBe(false)

    const card = await run({ action: 'card', person_id: id })
    expect(card.is_error).toBe(false)
    expect(card.content).toContain(tr('persona.card_header', { name: 'Lin', person_id: id }))
    expect(card.content).toContain(
      tr('persona.card_alias_plain', { participant: 'tg:lin', conversation: '' }),
    )
    // The card survives a restart because every change is written at once.
    expect(new PersonStore(file).findByParticipant('tg:lin')?.person_id).toBe(id)
  })
})
