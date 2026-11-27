import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { tr } from '@coworker/i18n'
import type { Tool } from './tools/registry.js'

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

export function inferChannelFromParticipantId(participantId: string): string {
  const id = participantId.trim()
  if (id.startsWith('tg:') || id.startsWith('telegram:')) return 'telegram'
  if (id.startsWith('wecom:')) return 'wecom'
  if (id.startsWith('weixin:')) return 'weixin'
  if (id.startsWith('openai:')) return 'openai'
  if (id.startsWith('coworker-desktop:')) return 'coworker_desktop'
  const idx = id.indexOf(':')
  return idx > 0 ? id.slice(0, idx) : ''
}

function normalizeAlias(
  raw: Partial<PersonAlias> & { participant_id?: string },
): PersonAlias | null {
  const participantId = String(raw.participant_id ?? '').trim()
  if (!participantId) return null
  const channel = String(raw.channel ?? '').trim() || inferChannelFromParticipantId(participantId)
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

function normalizePerson(raw: Record<string, unknown>): PersonRecord | null {
  const personId = String(raw['person_id'] ?? '').trim()
  if (!personId) return null
  const displayName = String(raw['display_name'] ?? raw['name'] ?? '').trim()
  const rawAliases = Array.isArray(raw['aliases']) ? raw['aliases'] : []
  const aliases = rawAliases
    .map((a) => (a && typeof a === 'object' ? normalizeAlias(a as Partial<PersonAlias>) : null))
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
  private persons = new Map<string, PersonRecord>()

  constructor(filePath?: string | null) {
    this.filePath = filePath ? path.resolve(filePath) : null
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
        const normalized = normalizePerson(item as Record<string, unknown>)
        if (normalized) this.persons.set(normalized.person_id, normalized)
      }
    } catch {
      // ignore corrupted file
    }
  }

  private save(): void {
    if (!this.filePath) return
    mkdirSync(path.dirname(this.filePath), { recursive: true })
    writeFileSync(
      this.filePath,
      JSON.stringify({ persons: [...this.persons.values()] }, null, 2),
      'utf8',
    )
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
      .map((a) => normalizeAlias(a))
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
        .map((a) => normalizeAlias(a))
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
        channel: options.channel?.trim() || inferChannelFromParticipantId(options.participantId),
        notes: [],
      })
    }
    if (options.note?.trim()) {
      person.notes.push(options.note.trim())
    }
    person.updated_at = now
    this.save()
    return { person, created }
  }

  unbind(personId: string, participantId: string): boolean {
    const person = this.persons.get(personId)
    if (!person) return false
    const before = person.aliases.length
    person.aliases = person.aliases.filter((a) => a.participant_id !== participantId)
    if (person.aliases.length === before) return false
    person.updated_at = new Date().toISOString()
    this.save()
    return true
  }

  addNote(personId: string, note: string): boolean {
    const person = this.persons.get(personId)
    if (!person) return false
    person.notes.push(note)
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

export function createPersonaTools(store: PersonStore): Tool[] {
  const personaTool: Tool = {
    definition: {
      name: 'persona',
      description: '管理人物档案（绑定通信地址、记录备注、查看人物卡片、解绑或删除）。',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['bind', 'unbind', 'note', 'card', 'list', 'delete'],
          },
          person_id: { type: 'string' },
          participant_id: { type: 'string' },
          conversation_id: { type: 'string' },
          name: { type: 'string' },
          note: { type: 'string' },
        },
        required: ['action'],
      },
    },
    async execute(args) {
      const action = String(args['action'] ?? '')
      if (action === 'list') {
        return JSON.stringify(store.list(), null, 2)
      }
      if (action === 'bind') {
        const participantId = String(args['participant_id'] ?? '').trim()
        if (!participantId) throw new Error(tr('tool_result.persona.bind_needs_participant'))
        if (participantId === 'openai:control') {
          throw new Error(tr('tool_result.persona.control_not_bindable'))
        }
        const { person, created } = store.bind({
          participantId,
          conversationId:
            typeof args['conversation_id'] === 'string' ? args['conversation_id'] : null,
          personId: typeof args['person_id'] === 'string' ? args['person_id'] : undefined,
          name: typeof args['name'] === 'string' ? args['name'] : undefined,
          note: typeof args['note'] === 'string' ? args['note'] : undefined,
        })
        return tr(
          created ? 'tool_result.persona.bind_created' : 'tool_result.persona.bind_attached',
          {
            name: person.display_name || person.person_id,
            person_id: person.person_id,
            participant_id: participantId,
          },
        )
      }
      if (action === 'card') {
        const personId = String(args['person_id'] ?? '').trim()
        if (!personId) throw new Error(tr('tool_result.persona.card_needs_person'))
        const person = store.get(personId)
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
        const personId = String(args['person_id'] ?? '').trim()
        if (!personId) throw new Error(tr('tool_result.persona.note_needs_person'))
        const note = String(args['note'] ?? '').trim()
        if (!note) throw new Error(tr('tool_result.persona.note_needs_content'))
        if (note.includes('\n')) throw new Error(tr('tool_result.persona.note_must_be_single_line'))
        const person = store.get(personId)
        if (!person)
          throw new Error(tr('tool_result.persona.person_missing', { person_id: personId }))
        store.addNote(personId, note)
        return tr('tool_result.persona.note_added', {
          name: person.display_name || person.person_id,
          person_id: person.person_id,
          count: 1,
        })
      }
      if (action === 'unbind') {
        const personId = String(args['person_id'] ?? '').trim()
        const participantId = String(args['participant_id'] ?? '').trim()
        if (!personId) throw new Error(tr('tool_result.persona.unbind_needs_person'))
        if (!participantId) throw new Error(tr('tool_result.persona.unbind_needs_address'))
        const person = store.get(personId)
        if (!person)
          throw new Error(tr('tool_result.persona.person_missing', { person_id: personId }))
        if (!store.unbind(personId, participantId)) {
          throw new Error(
            tr('tool_result.persona.unbind_not_found', { participant_id: participantId }),
          )
        }
        return tr('tool_result.persona.unbound', {
          name: person.display_name || person.person_id,
          person_id: person.person_id,
          participant_id: participantId,
        })
      }
      if (action === 'delete') {
        const personId = String(args['person_id'] ?? '').trim()
        if (!personId) throw new Error(tr('tool_result.persona.delete_needs_person'))
        const deleted = store.delete(personId)
        if (!deleted)
          throw new Error(tr('tool_result.persona.person_missing', { person_id: personId }))
        return tr('tool_result.persona.deleted', {
          name: deleted.display_name || deleted.person_id,
          person_id: deleted.person_id,
        })
      }
      throw new Error(`Unknown persona action: ${action}`)
    },
  }

  return [personaTool]
}
