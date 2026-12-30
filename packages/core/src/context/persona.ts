import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import type { ChannelMetadataQuery } from '@coworker/channel-contracts'
import { tr } from '@coworker/i18n'
import { getLogger } from '../logger.js'
import { writeFileAtomic } from '../runtime/overrides.js'
import { isHostControlParticipant } from '../sprite/spriteMessaging.js'
import type { Tool } from '../tools/registry.js'

const log = getLogger('core.persona')

export interface PersonAlias {
  participant_id: string
  conversation_id: string | null
  channel: string
  notes: string[]
}

export interface PersonRecord {
  person_id: string
  display_name: string
  aliases: PersonAlias[]
  notes: string[]
  created_at: string
  updated_at: string
}

/**
 * Channel owning a participant address: the live channel metadata decides;
 * runtimes without it fall back to the generic colon-prefix inference.
 */
export function inferChannelFromParticipantId(
  participantId: string,
  channelMeta?: ChannelMetadataQuery,
): string {
  const id = participantId.trim()
  const inferred = channelMeta?.inferChannelFromParticipant(id) ?? null
  if (inferred) return inferred
  const idx = id.indexOf(':')
  return idx > 0 ? id.slice(0, idx) : ''
}

function normalizeAlias(
  raw: Partial<PersonAlias> & { participant_id?: string },
  channelMeta?: ChannelMetadataQuery,
): PersonAlias | null {
  const participantId = String(raw.participant_id ?? '').trim()
  if (!participantId) return null
  const channel =
    String(raw.channel ?? '').trim() || inferChannelFromParticipantId(participantId, channelMeta)
  const notes = Array.isArray(raw.notes)
    ? raw.notes.map((n) => String(n).trim()).filter(Boolean)
    : []
  return {
    participant_id: participantId,
    conversation_id: raw.conversation_id ? String(raw.conversation_id) : null,
    channel,
    notes,
  }
}

function normalizePerson(
  raw: Record<string, unknown>,
  channelMeta?: ChannelMetadataQuery,
): PersonRecord | null {
  const personId = String(raw['person_id'] ?? '').trim()
  if (!personId) return null
  const displayName = String(raw['display_name'] ?? raw['name'] ?? '').trim()
  const rawAliases = Array.isArray(raw['aliases']) ? raw['aliases'] : []
  const aliases = rawAliases
    .map((a) =>
      a && typeof a === 'object' ? normalizeAlias(a as Partial<PersonAlias>, channelMeta) : null,
    )
    .filter((a): a is PersonAlias => a !== null)
  const notes = Array.isArray(raw['notes'])
    ? raw['notes'].map((n) => String(n).trim()).filter(Boolean)
    : []
  const now = new Date().toISOString()
  return {
    person_id: personId,
    display_name: displayName,
    aliases,
    notes,
    created_at: typeof raw['created_at'] === 'string' ? raw['created_at'] : now,
    updated_at: typeof raw['updated_at'] === 'string' ? raw['updated_at'] : now,
  }
}

/**
 * Persistent Persona store aligned with Python's `PersonStore`
 * (`person_id`, `display_name`, channel-typed `aliases`, single-line `notes`, and card rendering).
 */
export class PersonStore {
  private readonly filePath: string | null
  private readonly channelMeta: ChannelMetadataQuery | undefined
  private persons = new Map<string, PersonRecord>()

  constructor(filePath?: string | null, channelMeta?: ChannelMetadataQuery) {
    this.filePath = filePath ? path.resolve(filePath) : null
    this.channelMeta = channelMeta
    this.load()
  }

  private load(): void {
    if (!this.filePath || !existsSync(this.filePath)) return
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, 'utf8')) as unknown
      const list = Array.isArray(parsed)
        ? parsed
        : parsed &&
            typeof parsed === 'object' &&
            Array.isArray((parsed as { persons?: unknown[] }).persons)
          ? (parsed as { persons: unknown[] }).persons
          : []
      for (const item of list) {
        if (!item || typeof item !== 'object') continue
        const normalized = normalizePerson(item as Record<string, unknown>, this.channelMeta)
        if (normalized) this.persons.set(normalized.person_id, normalized)
      }
    } catch (err) {
      // ignore corrupted file
      log.warn(`Failed to load persons from ${this.filePath}:`, err)
    }
  }

  /** The whole file is replaced atomically, so a crash cannot leave it half written. */
  private save(): void {
    if (!this.filePath) return
    writeFileAtomic(this.filePath, JSON.stringify({ persons: [...this.persons.values()] }, null, 2))
  }

  list(): PersonRecord[] {
    return [...this.persons.values()]
  }

  get(personId: string): PersonRecord | null {
    return this.persons.get(personId) ?? null
  }

  create(options: {
    display_name?: string
    notes?: string[]
    aliases?: Array<Partial<PersonAlias> & { participant_id: string }>
  }): PersonRecord {
    const now = new Date().toISOString()
    const id = `person_${randomBytes(4).toString('hex')}`
    const aliases = (options.aliases ?? [])
      .map((a) => normalizeAlias(a, this.channelMeta))
      .filter((a): a is PersonAlias => a !== null)
    const notes = (options.notes ?? []).map((n) => n.trim()).filter(Boolean)
    const person: PersonRecord = {
      person_id: id,
      display_name: options.display_name?.trim() ?? '',
      aliases,
      notes,
      created_at: now,
      updated_at: now,
    }
    this.persons.set(id, person)
    this.save()
    return person
  }

  update(
    personId: string,
    patch: {
      display_name?: string | null
      notes?: string[] | null
      aliases?: Array<Partial<PersonAlias> & { participant_id: string }> | null
    },
  ): PersonRecord | null {
    const person = this.persons.get(personId)
    if (!person) return null
    if (patch.display_name !== undefined && patch.display_name !== null) {
      person.display_name = patch.display_name.trim()
    }
    if (patch.notes !== undefined && patch.notes !== null) {
      person.notes = patch.notes.map((n) => n.trim()).filter(Boolean)
    }
    if (patch.aliases !== undefined && patch.aliases !== null) {
      person.aliases = patch.aliases
        .map((a) => normalizeAlias(a, this.channelMeta))
        .filter((a): a is PersonAlias => a !== null)
    }
    person.updated_at = new Date().toISOString()
    this.save()
    return person
  }

  merge(keepId: string, dropId: string): PersonRecord | null {
    if (keepId === dropId) return null
    const keep = this.persons.get(keepId)
    const drop = this.persons.get(dropId)
    if (!keep || !drop) return null
    if (!keep.display_name && drop.display_name) {
      keep.display_name = drop.display_name
    }
    for (const alias of drop.aliases) {
      const exists = keep.aliases.some(
        (a) =>
          a.participant_id === alias.participant_id &&
          (a.conversation_id ?? null) === (alias.conversation_id ?? null),
      )
      if (!exists) keep.aliases.push(alias)
    }
    for (const note of drop.notes) {
      if (!keep.notes.includes(note)) keep.notes.push(note)
    }
    keep.updated_at = new Date().toISOString()
    this.persons.delete(dropId)
    this.save()
    return keep
  }

  findByParticipant(participantId: string, conversationId?: string | null): PersonRecord | null {
    for (const person of this.persons.values()) {
      for (const alias of person.aliases) {
        if (alias.participant_id !== participantId) continue
        if (alias.conversation_id && alias.conversation_id !== (conversationId ?? null)) continue
        return person
      }
    }
    return null
  }

  /**
   * Attaches an address to a person. With `personId` that person must exist:
   * an unknown id is an error rather than a silently created person.
   */
  bind(options: {
    participantId: string
    conversationId?: string | null
    channel?: string
    personId?: string
    name?: string
    note?: string
  }): { person: PersonRecord; created: boolean } {
    const now = new Date().toISOString()
    let person = options.personId ? this.persons.get(options.personId) : undefined
    if (options.personId && !person) {
      throw new Error(tr('tool_result.persona.person_missing', { person_id: options.personId }))
    }
    let created = false
    if (!person) {
      person = this.findByParticipant(options.participantId, options.conversationId) ?? undefined
    }
    if (!person) {
      const id = `person_${randomBytes(4).toString('hex')}`
      person = {
        person_id: id,
        display_name: options.name?.trim() || options.participantId,
        aliases: [],
        notes: [],
        created_at: now,
        updated_at: now,
      }
      this.persons.set(id, person)
      created = true
    } else if (options.name?.trim()) {
      person.display_name = options.name.trim()
    }

    const exists = person.aliases.some(
      (a) =>
        a.participant_id === options.participantId &&
        (a.conversation_id ?? null) === (options.conversationId ?? null),
    )
    if (!exists) {
      person.aliases.push({
        participant_id: options.participantId,
        conversation_id: options.conversationId ?? null,
        channel:
          options.channel?.trim() ||
          inferChannelFromParticipantId(options.participantId, this.channelMeta),
        notes: [],
      })
    }
    const note = options.note?.trim() ?? ''
    if (note && !person.notes.includes(note)) {
      person.notes.push(note)
    }
    person.updated_at = now
    this.save()
    return { person, created }
  }

  /**
   * Removes an address from a person; returns whether one was removed.
   *
   * Matching follows `findByParticipant`: without `conversationId` only an
   * address bound to every conversation is removed; with it, an address bound to
   * that conversation or to any conversation matches.
   */
  /**
   * Removes an address from a person; returns whether one was removed.
   *
   * With `conversationId`, the address bound to that conversation goes, or
   * else the address bound to every conversation. Without it only an address
   * bound to every conversation is removed, so a conversation-specific one is
   * never dropped by accident.
   */
  unbind(personId: string, participantId: string, conversationId?: string | null): boolean {
    const person = this.persons.get(personId)
    if (!person) return false
    const addresses = person.aliases
      .map((alias, index) => ({ alias, index }))
      .filter(({ alias }) => alias.participant_id === participantId)
    const exact = (bound: string | null): number | undefined =>
      addresses.find(({ alias }) => alias.conversation_id === bound)?.index
    const target = conversationId ? (exact(conversationId) ?? exact(null)) : exact(null)
    if (target === undefined) return false
    person.aliases.splice(target, 1)
    person.updated_at = new Date().toISOString()
    this.save()
    return true
  }

  /** Appends a person-level note unless the person already has it. */
  addNote(personId: string, note: string): boolean {
    const person = this.persons.get(personId)
    if (!person) return false
    const cleaned = note.trim()
    if (!cleaned || person.notes.includes(cleaned)) return true
    person.notes.push(cleaned)
    person.updated_at = new Date().toISOString()
    this.save()
    return true
  }

  /** Removes a person-level note; returns whether the person exists. */
  removeNote(personId: string, note: string): boolean {
    const person = this.persons.get(personId)
    if (!person) return false
    const index = person.notes.indexOf(note.trim())
    if (index === -1) return true
    person.notes.splice(index, 1)
    person.updated_at = new Date().toISOString()
    this.save()
    return true
  }

  delete(personId: string): PersonRecord | null {
    const person = this.persons.get(personId) ?? null
    if (!person) return null
    this.persons.delete(personId)
    this.save()
    return person
  }

  renderCard(person: PersonRecord): string {
    const hasContent = Boolean(
      person.display_name || person.notes.length > 0 || person.aliases.length > 0,
    )
    if (!hasContent) return ''
    const lines: string[] = [
      tr('persona.card_header', {
        name: person.display_name || person.person_id,
        person_id: person.person_id,
      }),
    ]
    if (person.notes.length > 0) {
      lines.push(tr('persona.card_notes_title'))
      for (const note of person.notes) {
        lines.push(tr('persona.card_note_item', { note }))
      }
    }
    if (person.aliases.length > 0) {
      lines.push(tr('persona.card_aliases_title'))
      for (const alias of person.aliases) {
        const conversation = alias.conversation_id
          ? tr('persona.card_alias_conversation', { conversation_id: alias.conversation_id })
          : ''
        lines.push(
          tr('persona.card_alias_plain', {
            participant: alias.participant_id,
            conversation,
          }),
        )
        for (const note of alias.notes) {
          lines.push(tr('persona.card_alias_note_item', { note }))
        }
      }
    }
    if (person.updated_at) {
      lines.push(tr('persona.card_updated_at', { ts: person.updated_at }))
    }
    return lines.join('\n')
  }
}

export function createPersonaTools(store: PersonStore, channelMeta?: ChannelMetadataQuery): Tool[] {
  const strArg = (value: unknown): string => (typeof value === 'string' ? value.trim() : '')

  /** A note is one line by design: the card renders one note per line. */
  const isMultiline = (note: string): boolean => note.includes('\n') || note.includes('\r')

  /**
   * Collects the notes of a `note` call from `notes` (a list, or a single
   * string) or the older `note`. Nothing is written when one of them spans
   * several lines.
   */
  const collectNotes = (args: Record<string, unknown>): string[] | string => {
    const raw = args['notes']
    const list = Array.isArray(raw) ? raw.map(String) : raw ? [String(raw)] : []
    const cleaned = list.map((note) => note.trim()).filter(Boolean)
    for (const note of cleaned) {
      if (isMultiline(note)) return tr('tool_result.persona.note_must_be_single_line')
    }
    return cleaned
  }

  const personaTool: Tool = {
    definition: {
      name: 'persona',
      description: '管理人物档案（绑定通信地址、记录备注、查看人物卡片、解绑或删除）。',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['bind', 'card', 'note', 'unbind', 'delete', 'merge', 'list'],
          },
          participant_id: { type: 'string' },
          conversation_id: { type: 'string' },
          person_id: { type: 'string' },
          name: { type: 'string' },
          note: { type: 'string' },
          notes: { type: 'array', items: { type: 'string' } },
          remove: { type: 'boolean' },
          keep_person_id: { type: 'string' },
          drop_person_id: { type: 'string' },
        },
        required: ['action'],
      },
    },
    async execute(args) {
      const action = String(args['action'] ?? '')
      const participantId = strArg(args['participant_id'])
      const conversationId = strArg(args['conversation_id']) || null
      const personId = strArg(args['person_id'])
      const person = personId ? store.get(personId) : null

      if (action === 'list') {
        return JSON.stringify(store.list(), null, 2)
      }
      if (action === 'bind') {
        if (!participantId) throw new Error(tr('tool_result.persona.bind_needs_participant'))
        // Host control addresses are never bindable: the channel metadata
        // names them, bare runtimes fall back to the `*:control` suffix rule.
        const isControl = channelMeta
          ? channelMeta.isControlParticipant(participantId)
          : isHostControlParticipant(participantId)
        if (isControl) {
          throw new Error(tr('tool_result.persona.control_not_bindable'))
        }
        const note = strArg(args['note'])
        // A multi-line note is refused before anything is written.
        if (note && isMultiline(note)) {
          throw new Error(tr('tool_result.persona.note_must_be_single_line'))
        }
        const { person: bound, created } = store.bind({
          participantId,
          conversationId,
          personId: personId || undefined,
          name: strArg(args['name']) || undefined,
          note: note || undefined,
        })
        return tr(
          created ? 'tool_result.persona.bind_created' : 'tool_result.persona.bind_attached',
          {
            name: bound.display_name || bound.person_id,
            person_id: bound.person_id,
            participant_id: participantId,
          },
        )
      }
      if (action === 'card') {
        if (!personId) throw new Error(tr('tool_result.persona.card_needs_person'))
        if (!person)
          throw new Error(tr('tool_result.persona.person_missing', { person_id: personId }))
        const card = store.renderCard(person)
        return (
          card ||
          tr('tool_result.persona.card_empty', {
            name: person.display_name || person.person_id,
            person_id: person.person_id,
          })
        )
      }
      if (action === 'note') {
        if (!personId) throw new Error(tr('tool_result.persona.note_needs_person'))
        const collected = collectNotes(args)
        if (typeof collected === 'string') throw new Error(collected)
        // `note` is the older single-note spelling of `notes`.
        const notes = collected.length > 0 ? collected : [strArg(args['note'])].filter(Boolean)
        if (notes.some(isMultiline)) {
          throw new Error(tr('tool_result.persona.note_must_be_single_line'))
        }
        if (notes.length === 0) throw new Error(tr('tool_result.persona.note_needs_content'))
        if (!person)
          throw new Error(tr('tool_result.persona.person_missing', { person_id: personId }))
        const remove = args['remove'] === true
        for (const note of notes) {
          if (remove) store.removeNote(personId, note)
          else store.addNote(personId, note)
        }
        return tr(remove ? 'tool_result.persona.note_removed' : 'tool_result.persona.note_added', {
          name: person.display_name || person.person_id,
          person_id: person.person_id,
          count: notes.length,
        })
      }
      if (action === 'unbind') {
        if (!personId) throw new Error(tr('tool_result.persona.unbind_needs_person'))
        const address = strArg(args['participant_id'])
        if (!address) throw new Error(tr('tool_result.persona.unbind_needs_address'))
        if (!person)
          throw new Error(tr('tool_result.persona.person_missing', { person_id: personId }))
        // With conversation_id only that conversation's address goes; without it
        // only an address bound to every conversation does.
        if (!store.unbind(personId, address, conversationId)) {
          throw new Error(tr('tool_result.persona.unbind_not_found', { participant_id: address }))
        }
        return tr('tool_result.persona.unbound', {
          name: person.display_name || person.person_id,
          person_id: person.person_id,
          participant_id: address,
        })
      }
      if (action === 'delete') {
        if (!personId) throw new Error(tr('tool_result.persona.delete_needs_person'))
        const deleted = store.delete(personId)
        if (!deleted)
          throw new Error(tr('tool_result.persona.person_missing', { person_id: personId }))
        return tr('tool_result.persona.deleted', {
          name: deleted.display_name || deleted.person_id,
          person_id: deleted.person_id,
        })
      }
      if (action === 'merge') {
        const keepId = strArg(args['keep_person_id'])
        const dropId = strArg(args['drop_person_id'])
        if (!keepId || !dropId) throw new Error(tr('tool_result.persona.merge_needs_both'))
        const keep = store.get(keepId)
        const drop = store.get(dropId)
        if (!keep || !drop || keepId === dropId) {
          throw new Error(tr('tool_result.persona.merge_invalid'))
        }
        store.merge(keepId, dropId)
        return tr('tool_result.persona.merge_done', {
          drop_name: drop.display_name || drop.person_id,
          drop_id: drop.person_id,
          keep_name: keep.display_name || keep.person_id,
          keep_id: keep.person_id,
        })
      }
      throw new Error(tr('tool_result.common.unknown_action', { action }))
    },
  }

  return [personaTool]
}
