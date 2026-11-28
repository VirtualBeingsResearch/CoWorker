import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { getLogger, tr } from '@coworker/core'
import type { TelegramChatKind, TelegramContactInfo } from './telegramAdapter.js'

const log = getLogger('channels.telegramState')

const SCHEMA_VERSION = 1
const CHAT_KINDS: ReadonlySet<string> = new Set(['private', 'group', 'channel'])

/** Everything one Bot instance remembers between restarts (Python `telegram/state.py::TelegramState`). */
export class TelegramState {
  botUserId: number | null
  offset: number
  /** Known chats by chat id. */
  readonly contacts: Map<number, TelegramContactInfo>

  constructor(
    init: {
      botUserId?: number | null
      offset?: number
      contacts?: Map<number, TelegramContactInfo>
    } = {},
  ) {
    this.botUserId = init.botUserId ?? null
    this.offset = init.offset ?? 0
    this.contacts = init.contacts ?? new Map()
  }

  /**
   * Bind the state to the Bot behind the configured token. A different Bot
   * must not reuse the update offset or the chats of the previous one.
   */
  resetForBot(botUserId: number): boolean {
    if (this.botUserId === null || this.botUserId === botUserId) {
      const changed = this.botUserId === null
      this.botUserId = botUserId
      return changed
    }
    this.botUserId = botUserId
    this.offset = 0
    this.contacts.clear()
    return true
  }
}

/**
 * Persist one Bot instance's update offset and known chats, without its token
 * (Python `telegram/state.py::TelegramStateStore`).
 */
export class TelegramStateStore {
  readonly filePath: string | null

  constructor(filePath: string | null) {
    this.filePath = filePath
  }

  load(): TelegramState {
    if (!this.filePath || !existsSync(this.filePath)) return new TelegramState()
    try {
      const raw = JSON.parse(readFileSync(this.filePath, 'utf8')) as {
        version?: unknown
        bot_user_id?: unknown
        offset?: unknown
        contacts?: unknown
      }
      if (!raw || typeof raw !== 'object' || raw.version !== SCHEMA_VERSION) {
        return new TelegramState()
      }
      const contacts = new Map<number, TelegramContactInfo>()
      for (const item of Array.isArray(raw.contacts) ? raw.contacts : []) {
        const contact = contactFromDict(item)
        if (contact) contacts.set(contact.chatId, contact)
      }
      return new TelegramState({
        botUserId: typeof raw.bot_user_id === 'number' ? raw.bot_user_id : null,
        offset:
          typeof raw.offset === 'number' && Number.isInteger(raw.offset)
            ? Math.max(0, raw.offset)
            : 0,
        contacts,
      })
    } catch (err) {
      log.warn(
        tr('channel.telegram.state_load_failed', {
          error: err instanceof Error ? err.message : String(err),
        }),
      )
      return new TelegramState()
    }
  }

  save(state: TelegramState): void {
    if (!this.filePath) return
    const temporary = path.join(path.dirname(this.filePath), `.${path.basename(this.filePath)}.tmp`)
    try {
      mkdirSync(path.dirname(this.filePath), { recursive: true })
      writeFileSync(
        temporary,
        JSON.stringify(
          {
            version: SCHEMA_VERSION,
            bot_user_id: state.botUserId,
            offset: state.offset,
            contacts: [...state.contacts.values()]
              .sort((a, b) => a.chatId - b.chatId)
              .map((contact) => ({
                chat_id: contact.chatId,
                kind: contact.kind,
                display_name: contact.displayName,
                username: contact.username,
              })),
          },
          null,
          2,
        ),
        'utf8',
      )
      renameSync(temporary, this.filePath)
    } catch (err) {
      try {
        rmSync(temporary, { force: true })
      } catch {
        // nothing more to do about it
      }
      log.warn(
        tr('channel.telegram.state_save_failed', {
          error: err instanceof Error ? err.message : String(err),
        }),
      )
    }
  }
}

function contactFromDict(value: unknown): TelegramContactInfo | null {
  if (!value || typeof value !== 'object') return null
  const raw = value as Record<string, unknown>
  const chatId = raw['chat_id']
  const kind = raw['kind']
  if (typeof chatId !== 'number' || typeof kind !== 'string' || !CHAT_KINDS.has(kind)) return null
  return {
    chatId,
    kind: kind as TelegramChatKind,
    displayName: String(raw['display_name'] ?? ''),
    username: String(raw['username'] ?? ''),
  }
}
