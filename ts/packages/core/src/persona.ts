import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { tr } from '@coworker/i18n'
import type { Tool } from './tools/registry.js'

export interface PersonAlias {
  participant_id: string
  conversation_id?: string | null
}

export interface PersonRecord {
  person_id: string
  name: string
  aliases: PersonAlias[]
  notes: string[]
  created_at: string
  updated_at: string
}

/**
 * Lightweight persistent Persona store matching Python's `PersonaContext`
 * (`person_id`, bound `participant_id` aliases, single-line notes, and card rendering).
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
      const raw = JSON.parse(readFileSync(this.filePath, 'utf8')) as PersonRecord[]
      if (Array.isArray(raw)) {
        for (const p of raw) {
          if (p?.person_id) this.persons.set(p.person_id, p)
        }
      }
    } catch {
      // ignore corrupted file
    }
  }

  private save(): void {
    if (!this.filePath) return
    mkdirSync(path.dirname(this.filePath), { recursive: true })
    writeFileSync(this.filePath, JSON.stringify([...this.persons.values()], null, 2), 'utf8')
  }

  list(): PersonRecord[] {
    return [...this.persons.values()]
  }

  get(personId: string): PersonRecord | null {
    return this.persons.get(personId) ?? null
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
        name: options.name?.trim() || options.participantId,
        aliases: [],
        notes: [],
        created_at: now,
        updated_at: now,
      }
      this.persons.set(id, person)
      created = true
    } else if (options.name?.trim()) {
      person.name = options.name.trim()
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
    if (person.notes.length === 0) return ''
    const lines = [`[人物卡片: ${person.name} (${person.person_id})]`]
    for (const note of person.notes) {
      lines.push(`- ${note}`)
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
          conversationId: typeof args['conversation_id'] === 'string' ? args['conversation_id'] : null,
          personId: typeof args['person_id'] === 'string' ? args['person_id'] : undefined,
          name: typeof args['name'] === 'string' ? args['name'] : undefined,
          note: typeof args['note'] === 'string' ? args['note'] : undefined,
        })
        return tr(created ? 'tool_result.persona.bind_created' : 'tool_result.persona.bind_attached', {
          name: person.name,
          person_id: person.person_id,
          participant_id: participantId,
        })
      }
      if (action === 'card') {
        const personId = String(args['person_id'] ?? '').trim()
        if (!personId) throw new Error(tr('tool_result.persona.card_needs_person'))
        const person = store.get(personId)
        if (!person) throw new Error(tr('tool_result.persona.person_missing', { person_id: personId }))
        const card = store.renderCard(person)
        return (
          card ||
          tr('tool_result.persona.card_empty', { name: person.name, person_id: person.person_id })
        )
      }
      if (action === 'note') {
        const personId = String(args['person_id'] ?? '').trim()
        if (!personId) throw new Error(tr('tool_result.persona.note_needs_person'))
        const note = String(args['note'] ?? '').trim()
        if (!note) throw new Error(tr('tool_result.persona.note_needs_content'))
        if (note.includes('\n')) throw new Error(tr('tool_result.persona.note_must_be_single_line'))
        const person = store.get(personId)
        if (!person) throw new Error(tr('tool_result.persona.person_missing', { person_id: personId }))
        store.addNote(personId, note)
        return tr('tool_result.persona.note_added', {
          name: person.name,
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
        if (!person) throw new Error(tr('tool_result.persona.person_missing', { person_id: personId }))
        if (!store.unbind(personId, participantId)) {
          throw new Error(tr('tool_result.persona.unbind_not_found', { participant_id: participantId }))
        }
        return tr('tool_result.persona.unbound', {
          name: person.name,
          person_id: person.person_id,
          participant_id: participantId,
        })
      }
      if (action === 'delete') {
        const personId = String(args['person_id'] ?? '').trim()
        if (!personId) throw new Error(tr('tool_result.persona.delete_needs_person'))
        const deleted = store.delete(personId)
        if (!deleted) throw new Error(tr('tool_result.persona.person_missing', { person_id: personId }))
        return tr('tool_result.persona.deleted', {
          name: deleted.name,
          person_id: deleted.person_id,
        })
      }
      throw new Error(`Unsupported persona action: ${action}`)
    },
  }
  return [personaTool]
}
