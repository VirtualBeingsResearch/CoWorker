import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { atomicWriteJsonSync, readJsonFileSync } from './jsonPersistence.js'
import { SPRITE_ID_PATTERN } from '@coworker/memory'

/**
 * Current manifest schema. Version 1 manifests (before `name_meaning`,
 * `prompt_template`, and `bound_participants` existed) are read and upgraded
 * in place by `normalizeSpriteManifest`.
 */
export const SPRITE_MANIFEST_VERSION = 2 as const
const SPRITE_READABLE_MANIFEST_VERSIONS: ReadonlySet<number> = new Set([1, SPRITE_MANIFEST_VERSION])
export const SPRITE_MANIFEST_FILENAME = 'manifest.json'
export const DEFAULT_MAX_ACTIVE_SPRITES = 5

export type SpriteStatus = 'active' | 'sleeping' | 'archived'

/**
 * An external conversation the main line handed to a sprite: the sprite now
 * answers it, inward and outward, until the main line takes it back.
 */
export interface SpriteParticipantBinding {
  participant_id: string
  /** `null` binds every conversation of the participant. */
  conversation_id: string | null
  bound_at: string
}

/** Longest sprite display name, in characters. */
export const SPRITE_NAME_MAX_LENGTH = 32

/** What is wrong with a proposed sprite name; `null` when it is acceptable. */
export type SpriteNameProblem = 'empty' | 'too_long' | 'taken' | 'host' | 'reserved'

/**
 * Persisted identity and runtime defaults of one sprite. Everything a sprite
 * needs to be reconstructed after a restart lives here or beside it in the
 * sprite directory.
 */
export interface SpriteManifest {
  version: typeof SPRITE_MANIFEST_VERSION
  /** Safe directory name and memory-owner suffix (`sprite:<id>`). */
  id: string
  name: string
  /** What the name means, told to the sprite as part of its identity. */
  name_meaning: string
  /** One-sentence responsibility. */
  role: string
  status: SpriteStatus
  /** Extra identity/working-style text layered over the shared prompt base. */
  system_prompt_overlay: string
  /**
   * The sprite's own system prompt template. Empty means the default layout,
   * which opens with the overlay and then the shared sections.
   */
  prompt_template: string
  /** Empty means "inherit the host brain's active model". */
  provider: string
  model: string
  thinking_effort: string | null
  /** Palaces this sprite claims as long-term domains. */
  palaces: string[]
  /** Authorized working directory; empty inherits the host workspace root. */
  workspace_path: string
  /** Participant/conversation ids this sprite may talk to directly. */
  authorized_participants: string[]
  /** External conversations handed over to this sprite. */
  bound_participants: SpriteParticipantBinding[]
  /** Bubble this sprite was promoted from, when PR 9 creates one that way. */
  promoted_from_bubble_id: string | null
  /** Whether the sprite receives the main line's idle tick. Off by default. */
  allow_tick: boolean
  /** Whether periodic explore/meta/audit subconscious modes are enabled. */
  enable_periodic_subconscious: boolean
  created_at: string
  updated_at: string
  archived_at: string | null
}

export interface SpriteManifestInput {
  id: string
  name: string
  name_meaning?: string
  role?: string
  status?: SpriteStatus
  system_prompt_overlay?: string
  prompt_template?: string
  provider?: string
  model?: string
  thinking_effort?: string | null
  palaces?: string[]
  workspace_path?: string
  authorized_participants?: string[]
  bound_participants?: SpriteParticipantBinding[]
  promoted_from_bubble_id?: string | null
  allow_tick?: boolean
  enable_periodic_subconscious?: boolean
  created_at?: string
  updated_at?: string
  archived_at?: string | null
}

const SPRITE_STATUSES: ReadonlySet<string> = new Set(['active', 'sleeping', 'archived'])

export class SpriteManifestError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SpriteManifestError'
  }
}

export function isValidSpriteId(id: unknown): id is string {
  return typeof id === 'string' && SPRITE_ID_PATTERN.test(id.trim())
}

/** Returns the trimmed id, or throws when it could address another directory. */
export function assertValidSpriteId(id: unknown): string {
  const text = typeof id === 'string' ? id.trim() : ''
  if (!SPRITE_ID_PATTERN.test(text)) {
    throw new SpriteManifestError(
      `Invalid sprite id '${String(id)}'; expected [a-z0-9][a-z0-9_-]{0,47}`,
    )
  }
  return text
}

/** `<dataDir>/sprites`, resolved once so every path helper shares one root. */
export function spritesRoot(dataDir: string): string {
  return path.resolve(dataDir, 'sprites')
}

function assertInside(root: string, candidate: string): string {
  const relative = path.relative(root, candidate)
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new SpriteManifestError(`Path escapes the sprite root: ${candidate}`)
  }
  return candidate
}

/** `<dataDir>/sprites/<sprite_id>/`, with traversal rejected before any write. */
export function spriteDirectory(dataDir: string, spriteId: string): string {
  const id = assertValidSpriteId(spriteId)
  const root = spritesRoot(dataDir)
  return assertInside(root, path.join(root, id))
}

export function spriteManifestPath(dataDir: string, spriteId: string): string {
  return path.join(spriteDirectory(dataDir, spriteId), SPRITE_MANIFEST_FILENAME)
}

/** Identity directory owned by the sprite (`name.txt`, `personality.md`). */
export function spriteIdentityDir(dataDir: string, spriteId: string): string {
  return path.join(spriteDirectory(dataDir, spriteId), 'identity')
}

/** The sprite's own living reasoning framework. */
export function spriteThinkingPath(dataDir: string, spriteId: string): string {
  return path.join(spriteDirectory(dataDir, spriteId), 'thinking.md')
}

/** Independent short-term memory, pinned items, and memory tree. */
export function spriteShortTermSnapshotPath(dataDir: string, spriteId: string): string {
  return path.join(spriteDirectory(dataDir, spriteId), 'short_term_snapshot.json')
}

/** Independent task board (Python-compatible JSON). */
export function spriteTasksPath(dataDir: string, spriteId: string): string {
  return path.join(spriteDirectory(dataDir, spriteId), 'tasks.json')
}

/** Independent alarms. */
export function spriteAlarmsPath(dataDir: string, spriteId: string): string {
  return path.join(spriteDirectory(dataDir, spriteId), 'alarms.json')
}

/** Root of the sprite's interaction logs and bubble artifacts. */
export function spriteLogsDir(dataDir: string, spriteId: string): string {
  return path.join(spriteDirectory(dataDir, spriteId), 'logs')
}

export const SPRITE_DIRECT_CHAT_FILENAME = 'direct_chat.jsonl'

export type SpriteDirectChatRole = 'caretaker' | 'sprite'

export interface SpriteDirectChatAttachment {
  filename: string
  media_type: string
  saved_path: string
}

/**
 * One persisted turn of the local caretaker <-> sprite direct chat. The file is
 * append-only JSONL so a crash cannot corrupt earlier history and a restart can
 * show the conversation without replaying model context.
 */
export interface SpriteDirectChatMessage {
  id: string
  role: SpriteDirectChatRole
  /** `admin:direct` for a caretaker turn, `sprite:<id>` for a sprite reply. */
  participant_id: string
  content: string
  timestamp: string
  conversation_id: string | null
  attachments: SpriteDirectChatAttachment[]
}

export interface SpriteDirectChatInput {
  role: SpriteDirectChatRole
  participant_id: string
  content: string
  timestamp?: string
  conversation_id?: string | null
  attachments?: SpriteDirectChatAttachment[]
}

/** `<spriteDir>/direct_chat.jsonl`, with traversal rejected before any write. */
export function spriteDirectChatPath(dataDir: string, spriteId: string): string {
  return path.join(spriteDirectory(dataDir, spriteId), SPRITE_DIRECT_CHAT_FILENAME)
}

function normalizeDirectChatAttachments(value: unknown): SpriteDirectChatAttachment[] {
  if (!Array.isArray(value)) return []
  const out: SpriteDirectChatAttachment[] = []
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const record = item as Record<string, unknown>
    const filename = typeof record['filename'] === 'string' ? record['filename'].trim() : ''
    const savedPath = typeof record['saved_path'] === 'string' ? record['saved_path'].trim() : ''
    if (!filename && !savedPath) continue
    out.push({
      filename: filename || path.basename(savedPath),
      media_type:
        typeof record['media_type'] === 'string' && record['media_type'].trim()
          ? record['media_type'].trim()
          : 'application/octet-stream',
      saved_path: savedPath,
    })
  }
  return out
}

function normalizeDirectChatLine(raw: unknown): SpriteDirectChatMessage | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const value = raw as Record<string, unknown>
  const role = value['role']
  if (role !== 'caretaker' && role !== 'sprite') return null
  const participant =
    typeof value['participant_id'] === 'string' ? value['participant_id'].trim() : ''
  const content = typeof value['content'] === 'string' ? value['content'] : ''
  const attachments = normalizeDirectChatAttachments(value['attachments'])
  if (!participant || (!content.trim() && attachments.length === 0)) return null
  const timestamp =
    typeof value['timestamp'] === 'string' && !Number.isNaN(Date.parse(value['timestamp']))
      ? value['timestamp']
      : new Date(0).toISOString()
  return {
    id:
      typeof value['id'] === 'string' && value['id'].trim()
        ? value['id'].trim()
        : `dmsg_${timestamp}_${randomBytes(4).toString('hex')}`,
    role,
    participant_id: participant,
    content,
    timestamp,
    conversation_id:
      typeof value['conversation_id'] === 'string' && value['conversation_id'].trim()
        ? value['conversation_id'].trim()
        : null,
    attachments,
  }
}

/** One page of the direct chat, oldest first, and where the next page starts. */
export interface SpriteDirectChatPage {
  messages: SpriteDirectChatMessage[]
  /** The id of the last message in `messages`, or `after` when nothing is newer. */
  cursor: string | null
  /** Every persisted turn, including those outside this page. */
  total: number
}

function readDirectChatLines(dataDir: string, spriteId: string): SpriteDirectChatMessage[] {
  const file = spriteDirectChatPath(dataDir, spriteId)
  if (!existsSync(file)) return []
  const messages: SpriteDirectChatMessage[] = []
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue
    try {
      const message = normalizeDirectChatLine(JSON.parse(line) as unknown)
      if (message) messages.push(message)
    } catch {
      // A partially written final line must not hide the readable history.
    }
  }
  return messages
}

/**
 * Newest `limit` messages, oldest first; malformed JSONL lines are skipped.
 * With `after`, the id of a message the caller already has, only what follows
 * it is returned; an id the file no longer holds falls back to the newest messages.
 */
export function readSpriteDirectChatPage(
  dataDir: string,
  spriteId: string,
  limit = 200,
  after: string | null = null,
): SpriteDirectChatPage {
  const messages = readDirectChatLines(dataDir, spriteId)
  const bounded = Number.isFinite(limit) ? Math.max(0, Math.min(1000, Math.trunc(limit))) : 200
  const cursor = after ? messages.findIndex((message) => message.id === after) : -1
  const page =
    bounded <= 0
      ? []
      : cursor >= 0
        ? messages.slice(cursor + 1, cursor + 1 + bounded)
        : messages.slice(-bounded)
  const last = page.at(-1)
  return {
    messages: page,
    cursor: last ? last.id : after,
    total: messages.length,
  }
}

/** Newest `limit` messages, oldest first. */
export function readSpriteDirectChat(
  dataDir: string,
  spriteId: string,
  limit = 200,
): SpriteDirectChatMessage[] {
  return readSpriteDirectChatPage(dataDir, spriteId, limit).messages
}

/** Total persisted direct-chat turns, including turns outside a limited read. */
export function countSpriteDirectChat(dataDir: string, spriteId: string): number {
  const file = spriteDirectChatPath(dataDir, spriteId)
  if (!existsSync(file)) return 0
  let count = 0
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue
    try {
      if (normalizeDirectChatLine(JSON.parse(line) as unknown)) count += 1
    } catch {
      // Ignore malformed lines, matching the history reader.
    }
  }
  return count
}

/** Appends one direct-chat turn and returns the normalized record. */
export function appendSpriteDirectChat(
  dataDir: string,
  spriteId: string,
  input: SpriteDirectChatInput,
): SpriteDirectChatMessage {
  const message = normalizeDirectChatLine({
    id: `dmsg_${Date.now().toString(36)}_${randomBytes(4).toString('hex')}`,
    role: input.role,
    participant_id: input.participant_id,
    content: input.content,
    timestamp: input.timestamp ?? new Date().toISOString(),
    conversation_id: input.conversation_id ?? null,
    attachments: input.attachments ?? [],
  })
  if (!message) throw new SpriteManifestError('direct chat message must have content')
  const file = spriteDirectChatPath(dataDir, spriteId)
  mkdirSync(path.dirname(file), { recursive: true })
  appendFileSync(file, `${JSON.stringify(message)}\n`, 'utf8')
  return message
}

/** Snapshots of the bubbles the sprite itself spawned. */
export function spriteBubbleStateDir(dataDir: string, spriteId: string): string {
  return path.join(spriteLogsDir(dataDir, spriteId), 'bubbles', 'state')
}

export const SPRITE_WEB_CHAT_PARTICIPANTS_FILENAME = 'web_chat_participants.json'
/** Upper bound on remembered direct Web Chat participants, newest first. */
export const SPRITE_WEB_CHAT_PARTICIPANTS_LIMIT = 200

/** `<spriteDir>/web_chat_participants.json`: direct Web Chat, never an IM allow-list. */
export function spriteWebChatParticipantsPath(dataDir: string, spriteId: string): string {
  return path.join(spriteDirectory(dataDir, spriteId), SPRITE_WEB_CHAT_PARTICIPANTS_FILENAME)
}

/**
 * The participants that have talked directly with this sprite over Web Chat.
 * This list is deliberately independent of `authorized_participants` and
 * `bound_participants`: the local foreground channel needs no external IM
 * authorization, and remembering who spoke keeps a reply path open after a
 * restart.
 */
export function readSpriteWebChatParticipants(dataDir: string, spriteId: string): string[] {
  const file = spriteWebChatParticipantsPath(dataDir, spriteId)
  if (!existsSync(file)) return []
  try {
    const raw = readJsonFileSync<unknown>(file)
    const value = Array.isArray(raw)
      ? raw
      : raw && typeof raw === 'object' && !Array.isArray(raw)
        ? (raw as Record<string, unknown>)['participants']
        : null
    if (!Array.isArray(value)) return []
    const seen = new Set<string>()
    const out: string[] = []
    for (const item of value) {
      if (typeof item !== 'string') continue
      const participant = item.trim()
      if (!participant || seen.has(participant)) continue
      seen.add(participant)
      out.push(participant)
    }
    return out
  } catch {
    // A corrupt list only loses reply permission; the next direct message repairs it.
    return []
  }
}

/** Records a direct Web Chat participant, keeping the most recent `limit` entries. */
export function rememberSpriteWebChatParticipant(
  dataDir: string,
  spriteId: string,
  participantId: string,
  limit = SPRITE_WEB_CHAT_PARTICIPANTS_LIMIT,
): string[] {
  const participant = participantId.trim()
  if (!participant) return readSpriteWebChatParticipants(dataDir, spriteId)
  const bounded = Number.isFinite(limit)
    ? Math.max(1, Math.trunc(limit))
    : SPRITE_WEB_CHAT_PARTICIPANTS_LIMIT
  const current = readSpriteWebChatParticipants(dataDir, spriteId).filter(
    (item) => item !== participant,
  )
  current.push(participant)
  const next = current.slice(-bounded)
  atomicWriteJsonSync(spriteWebChatParticipantsPath(dataDir, spriteId), next)
  return next
}

/** Bubble logs and isolated workspaces of the sprite. */
export function spriteBubbleLogsDir(dataDir: string, spriteId: string): string {
  return path.join(spriteLogsDir(dataDir, spriteId), 'bubbles')
}

/** Creates the complete, empty layout of one sprite directory. */
export function ensureSpriteDirectoryLayout(directory: string): void {
  for (const child of [
    directory,
    path.join(directory, 'identity'),
    path.join(directory, 'logs'),
    path.join(directory, 'logs', 'bubbles'),
    path.join(directory, 'logs', 'bubbles', 'state'),
  ]) {
    mkdirSync(child, { recursive: true })
  }
}

function asString(value: unknown, field: string): string {
  if (value === undefined || value === null) return ''
  if (typeof value !== 'string') {
    throw new SpriteManifestError(`'${field}' must be a string`)
  }
  return value.trim()
}

function asOptionalString(value: unknown, field: string): string | null {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string') {
    throw new SpriteManifestError(`'${field}' must be a string or null`)
  }
  const text = value.trim()
  return text || null
}

function asStringList(value: unknown, field: string): string[] {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) {
    throw new SpriteManifestError(`'${field}' must be an array of strings`)
  }
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of value) {
    if (typeof item !== 'string') {
      throw new SpriteManifestError(`'${field}' must contain only strings`)
    }
    const trimmed = item.trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
  }
  return out
}

function asBoolean(value: unknown, field: string, fallback: boolean): boolean {
  if (value === undefined || value === null) return fallback
  if (typeof value !== 'boolean') {
    throw new SpriteManifestError(`'${field}' must be a boolean`)
  }
  return value
}

function asBindings(value: unknown, field: string, nowIso: string): SpriteParticipantBinding[] {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) {
    throw new SpriteManifestError(`'${field}' must be an array`)
  }
  const out: SpriteParticipantBinding[] = []
  const seen = new Set<string>()
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new SpriteManifestError(`'${field}' must contain only objects`)
    }
    const record = item as Record<string, unknown>
    const participant = asString(record['participant_id'], `${field}.participant_id`)
    if (!participant) continue
    const conversation = asOptionalString(record['conversation_id'], `${field}.conversation_id`)
    const key = `${participant}\u0000${conversation ?? ''}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push({
      participant_id: participant,
      conversation_id: conversation,
      bound_at: asTimestamp(record['bound_at'], `${field}.bound_at`, nowIso),
    })
  }
  return out
}

function asTimestamp(value: unknown, field: string, fallback: string): string {
  if (value === undefined || value === null || value === '') return fallback
  if (typeof value !== 'string') {
    throw new SpriteManifestError(`'${field}' must be an ISO timestamp`)
  }
  if (Number.isNaN(Date.parse(value))) {
    throw new SpriteManifestError(`'${field}' must be an ISO timestamp`)
  }
  return value
}

/**
 * Validates a raw manifest object and fills optional fields with their
 * documented defaults. Unknown fields are ignored, so a newer writer does not
 * break an older reader.
 */
export function normalizeSpriteManifest(raw: unknown, now = new Date()): SpriteManifest {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new SpriteManifestError('manifest must be a JSON object')
  }
  const value = raw as Record<string, unknown>
  if (
    typeof value['version'] !== 'number' ||
    !SPRITE_READABLE_MANIFEST_VERSIONS.has(value['version'])
  ) {
    throw new SpriteManifestError(
      `unsupported manifest version ${String(value['version'])} (expected ${SPRITE_MANIFEST_VERSION})`,
    )
  }
  const id = assertValidSpriteId(value['id'])
  const name = asString(value['name'], 'name')
  if (!name) throw new SpriteManifestError(`'name' is required`)
  const rawStatus = asString(value['status'], 'status') || 'active'
  if (!SPRITE_STATUSES.has(rawStatus)) {
    throw new SpriteManifestError(`invalid status '${rawStatus}'`)
  }
  const nowIso = now.toISOString()
  const createdAt = asTimestamp(value['created_at'], 'created_at', nowIso)
  const updatedAt = asTimestamp(value['updated_at'], 'updated_at', createdAt)
  return {
    version: SPRITE_MANIFEST_VERSION,
    id,
    name,
    name_meaning: asString(value['name_meaning'], 'name_meaning'),
    role: asString(value['role'], 'role'),
    status: rawStatus as SpriteStatus,
    system_prompt_overlay: asString(value['system_prompt_overlay'], 'system_prompt_overlay'),
    prompt_template: asString(value['prompt_template'], 'prompt_template'),
    provider: asString(value['provider'], 'provider'),
    model: asString(value['model'], 'model'),
    thinking_effort: asOptionalString(value['thinking_effort'], 'thinking_effort'),
    palaces: asStringList(value['palaces'], 'palaces'),
    workspace_path: asString(value['workspace_path'], 'workspace_path'),
    authorized_participants: asStringList(
      value['authorized_participants'],
      'authorized_participants',
    ),
    bound_participants: asBindings(value['bound_participants'], 'bound_participants', updatedAt),
    promoted_from_bubble_id: asOptionalString(
      value['promoted_from_bubble_id'],
      'promoted_from_bubble_id',
    ),
    allow_tick: asBoolean(value['allow_tick'], 'allow_tick', false),
    enable_periodic_subconscious: asBoolean(
      value['enable_periodic_subconscious'],
      'enable_periodic_subconscious',
      false,
    ),
    created_at: createdAt,
    updated_at: updatedAt,
    archived_at: asOptionalString(value['archived_at'], 'archived_at'),
  }
}

/** Builds a complete manifest from creation input. */
export function makeSpriteManifest(input: SpriteManifestInput, now = new Date()): SpriteManifest {
  const nowIso = now.toISOString()
  return normalizeSpriteManifest(
    {
      version: SPRITE_MANIFEST_VERSION,
      status: 'active',
      ...input,
      allow_tick: input.allow_tick ?? false,
      enable_periodic_subconscious: input.enable_periodic_subconscious ?? false,
      created_at: input.created_at ?? nowIso,
      updated_at: input.updated_at ?? nowIso,
      archived_at: input.archived_at ?? null,
    },
    now,
  )
}

/** Reads and validates one sprite manifest; `null` when it does not exist. */
export function readSpriteManifest(dataDir: string, spriteId: string): SpriteManifest | null {
  const file = spriteManifestPath(dataDir, spriteId)
  if (!existsSync(file)) return null
  return normalizeSpriteManifest(readJsonFileSync<unknown>(file))
}

/** Atomically writes one sprite manifest. */
export function writeSpriteManifest(dataDir: string, manifest: SpriteManifest): SpriteManifest {
  const normalized = normalizeSpriteManifest(manifest)
  atomicWriteJsonSync(spriteManifestPath(dataDir, normalized.id), normalized)
  return normalized
}

/** The sprite's authorized working directory, resolved from the host root. */
export function resolveSpriteWorkspace(workspacePath: string, fallbackRoot: string): string {
  const value = workspacePath.trim()
  if (!value) return path.resolve(fallbackRoot)
  return path.isAbsolute(value) ? path.resolve(value) : path.resolve(fallbackRoot, value)
}

/**
 * Converts a display name to the safe id suffix (`[a-z0-9_-]`). A name with no
 * usable characters falls back to a short random suffix.
 */
export function spriteIdSlug(name: string): string {
  const slug = name
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32)
  return slug || randomBytes(4).toString('hex')
}

/** `spr_<slug>`, made unique against the ids the caller already knows. */
export function generateSpriteId(
  name: string,
  isTaken: (id: string) => boolean = () => false,
): string {
  const base = `spr_${spriteIdSlug(name)}`.slice(0, 48)
  if (!isTaken(base)) return base
  for (let suffix = 2; suffix < 1000; suffix += 1) {
    const tail = `-${suffix}`
    const candidate = `${base.slice(0, 48 - tail.length)}${tail}`
    if (!isTaken(candidate)) return candidate
  }
  return `spr_${randomBytes(8).toString('hex').slice(0, 16)}`
}

/** Every readable, valid manifest under `<dataDir>/sprites`, sorted by id. */
export function listSpriteManifests(
  dataDir: string,
  onWarning?: (message: string, error?: unknown) => void,
): SpriteManifest[] {
  const root = spritesRoot(dataDir)
  if (!existsSync(root)) return []
  const manifests: SpriteManifest[] = []
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const manifestFile = path.join(root, entry.name, SPRITE_MANIFEST_FILENAME)
    if (!existsSync(manifestFile)) continue
    try {
      manifests.push(normalizeSpriteManifest(readJsonFileSync<unknown>(manifestFile)))
    } catch (err) {
      onWarning?.(`Skipping unreadable sprite manifest: ${manifestFile}`, err)
    }
  }
  return manifests.sort((a, b) => a.id.localeCompare(b.id))
}

/** Removes one sprite directory after re-validating the id. */
export function removeSpriteDirectory(dataDir: string, spriteId: string): void {
  rmSync(spriteDirectory(dataDir, spriteId), { recursive: true, force: true })
}

/** A display name with its whitespace collapsed; names are stored and compared this way. */
export function normalizeSpriteName(raw: unknown): string {
  return typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim() : ''
}

/** Names that are the host's own address or the caretaker's, or read like one. */
const RESERVED_SPRITE_NAME_PATTERN = /^(main|主线|host|admin:direct)$/i
const ADDRESS_LIKE_SPRITE_NAME_PATTERN = /^(sprite|bubble):/i

/**
 * Checks a name the way naming a living being deserves: never empty, never
 * a sibling's name, never the host's own name, and never something that
 * reads as an address.
 */
export function spriteNameProblem(
  name: string,
  options: { existingNames?: readonly string[]; hostName?: string } = {},
): SpriteNameProblem | null {
  const normalized = normalizeSpriteName(name)
  if (!normalized) return 'empty'
  if ([...normalized].length > SPRITE_NAME_MAX_LENGTH) return 'too_long'
  const key = normalized.toLowerCase()
  if (
    RESERVED_SPRITE_NAME_PATTERN.test(key) ||
    ADDRESS_LIKE_SPRITE_NAME_PATTERN.test(key) ||
    key.endsWith(':control')
  ) {
    return 'reserved'
  }
  const host = normalizeSpriteName(options.hostName)
  if (host && host.toLowerCase() === key) return 'host'
  if (
    options.existingNames?.some((existing) => normalizeSpriteName(existing).toLowerCase() === key)
  ) {
    return 'taken'
  }
  return null
}

/** A conversation of an external participant, as a transfer or a message names it. */
export interface SpriteConversationRef {
  participant_id: string
  conversation_id?: string | null
}

/** Whether `binding` covers a conversation; a whole-participant binding covers every one. */
function bindingCoversConversation(
  binding: SpriteConversationRef,
  conversationId: string | null | undefined,
): boolean {
  if (binding.conversation_id === null || binding.conversation_id === undefined) return true
  return binding.conversation_id === (conversationId ?? null)
}

/**
 * The binding of `manifest` that covers a message: the one for exactly this
 * conversation first, then the one for every conversation of the participant.
 */
export function findSpriteBinding(
  manifest: Pick<SpriteManifest, 'bound_participants'>,
  participantId: string,
  conversationId?: string | null,
): SpriteParticipantBinding | null {
  const exact = manifest.bound_participants.find(
    (binding) =>
      binding.participant_id === participantId &&
      binding.conversation_id !== null &&
      binding.conversation_id === (conversationId ?? null),
  )
  if (exact) return exact
  return (
    manifest.bound_participants.find(
      (binding) => binding.participant_id === participantId && binding.conversation_id === null,
    ) ?? null
  )
}

/** Whether the binding `outer` already covers every message `inner` would cover. */
export function bindingCovers(outer: SpriteConversationRef, inner: SpriteConversationRef): boolean {
  return (
    outer.participant_id === inner.participant_id &&
    bindingCoversConversation(outer, inner.conversation_id)
  )
}

/** Whether a message could match both bindings, so one conversation would reach two owners. */
export function bindingsOverlap(a: SpriteConversationRef, b: SpriteConversationRef): boolean {
  if (a.participant_id !== b.participant_id) return false
  const left = a.conversation_id ?? null
  const right = b.conversation_id ?? null
  return left === null || right === null || left === right
}

/** `wecom:single:alice`, or `wecom:single:alice / conv-1` for one conversation. */
export function describeSpriteConversation(ref: SpriteConversationRef): string {
  const conversation = typeof ref.conversation_id === 'string' ? ref.conversation_id.trim() : ''
  return conversation ? `${ref.participant_id} / ${conversation}` : ref.participant_id
}
