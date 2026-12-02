import path from 'node:path'
import { atomicWriteJsonSync, tr, getLogger } from '@coworker/core'
import { DetailStore, safeDetailKey, type DetailStoreOptions } from './detailStore.js'

const log = getLogger('channels.desktopRegistry')

const PIN_ID = 'coworker_desktop_registry'
const RECENT_CONVERSATIONS_PER_ACTOR = 4
const CONVERSATION_TITLE_LIMIT = 24
const MAX_ACTOR_ID_LENGTH = 64
/** Lower-case identifier made of the characters an actor ID may carry. */
const ACTOR_ID_PATTERN = /^[a-z0-9][a-z0-9._:-]*$/

/**
 * Participant prefixes that speak the Desktop/Workbench protocol.
 *
 * `coworker-desktop` is the Electron client; `coworker-dsh` is a dynamically
 * configured DSH agent preset or provider. Both channels share the same
 * snapshot, approval, user-input, and pinned-context handling.
 */
export const DESKTOP_PARTICIPANT_PREFIXES = ['coworker-desktop:', 'coworker-dsh:'] as const

export function isDesktopProtocolParticipant(participantId: string): boolean {
  return DESKTOP_PARTICIPANT_PREFIXES.some((prefix) => participantId.startsWith(prefix))
}

/**
 * Whether a client-supplied actor ID is a safe identifier.
 *
 * The protocol used to accept only `local`, `codex`, and `claude`. Dynamic
 * Desktop/DSH agent presets need their own IDs (`dsh:standard`, ...), so the
 * format is validated instead of the value being enumerated. The ID is also
 * part of a persisted path, so traversal and separators are rejected outright.
 */
export function isValidDesktopActorId(value: string): boolean {
  if (!value || value.length > MAX_ACTOR_ID_LENGTH) return false
  if (value.includes('/') || value.includes('\\') || value.includes('..')) return false
  return ACTOR_ID_PATTERN.test(value)
}

function optionalText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed || undefined
}

export interface PinnedContextSink {
  pin(
    pinId: string,
    label: string,
    content: string,
    options?: { filePath?: string | null; systemManaged?: boolean },
  ): unknown
  unpin(pinId: string): boolean
}

export interface DesktopActorState {
  desktop_id: string
  display_name: string
  actor_id: string
  participant_id: string
  protocol_version: number
  /** Which client produced the actor: `desktop`, `dsh`, or a future kind. */
  client_kind?: string
  /** Human-facing preset name when it differs from the actor ID. */
  display_label?: string
  /** Advertised capabilities of the client/preset, kept verbatim. */
  capabilities?: Record<string, unknown>
  snapshot: Record<string, unknown>
}

function asDictList(value: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(value)) return []
  return value.filter((item): item is Record<string, unknown> =>
    Boolean(item && typeof item === 'object' && !Array.isArray(item)),
  )
}

function normalizePath(value: string): string {
  return value.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
}

function groupByDesktop(actors: Iterable<DesktopActorState>): DesktopActorState[][] {
  const sorted = [...actors].sort(
    (a, b) => a.desktop_id.localeCompare(b.desktop_id) || a.actor_id.localeCompare(b.actor_id),
  )
  const grouped = new Map<string, DesktopActorState[]>()
  for (const actor of sorted) {
    let bucket = grouped.get(actor.desktop_id)
    if (!bucket) {
      bucket = []
      grouped.set(actor.desktop_id, bucket)
    }
    bucket.push(actor)
  }
  return [...grouped.values()]
}

function recentProjects(
  projects: Array<Record<string, unknown>>,
): Array<[Record<string, unknown>, Array<Record<string, unknown>>]> {
  const ranked: Array<{
    rank: string
    projectIndex: number
    conversationIndex: number
    conversation: Record<string, unknown>
  }> = []
  for (let projectIndex = 0; projectIndex < projects.length; projectIndex += 1) {
    const project = projects[projectIndex]!
    const recents = asDictList(project['recent_conversations'])
    for (let convIndex = 0; convIndex < recents.length; convIndex += 1) {
      const conversation = recents[convIndex]!
      const updatedAt = conversation['updated_at']
      ranked.push({
        rank: typeof updatedAt === 'string' ? updatedAt : '',
        projectIndex,
        conversationIndex: convIndex,
        conversation,
      })
    }
  }
  ranked.sort((a, b) => {
    if (a.rank !== b.rank) return b.rank.localeCompare(a.rank)
    if (a.projectIndex !== b.projectIndex) return a.projectIndex - b.projectIndex
    return a.conversationIndex - b.conversationIndex
  })
  const selected = ranked.slice(0, RECENT_CONVERSATIONS_PER_ACTOR)
  const conversationsByProject = new Map<number, Array<Record<string, unknown>>>()
  for (const item of selected) {
    let list = conversationsByProject.get(item.projectIndex)
    if (!list) {
      list = []
      conversationsByProject.set(item.projectIndex, list)
    }
    list.push(item.conversation)
  }
  return [...conversationsByProject.entries()].map(([projectIndex, conversations]) => [
    projects[projectIndex]!,
    conversations,
  ])
}

function projectSummary(
  project: Record<string, unknown>,
  visibleConversationCount: number,
): string {
  const available = asDictList(project['recent_conversations']).length
  const matched = project['matched_conversation_count']
  const total =
    typeof matched === 'number' && Number.isInteger(matched)
      ? Math.max(matched, available)
      : available
  if (total > visibleConversationCount) {
    return tr('channel.desktop.project_partial', {
      shown: visibleConversationCount,
      matched: total,
    })
  }
  if (project['truncated'] === true || project['complete'] === false) {
    return tr('channel.desktop.project_incomplete')
  }
  return ''
}

function appendProject(
  lines: string[],
  project: Record<string, unknown>,
  visibleConversationCount: number,
): void {
  if (project['scope'] === 'conversation') {
    lines.push(tr('channel.desktop.conversations'))
    return
  }
  const name = String(project['name'] || tr('channel.desktop.unknown_project'))
  const projectId = String(project['project_id'] || 'unknown')
  const rawPath = project['path']
  const pathNote =
    typeof rawPath === 'string' && rawPath && normalizePath(rawPath) !== normalizePath(projectId)
      ? tr('channel.desktop.project_path', { path: rawPath })
      : ''
  const summary = projectSummary(project, visibleConversationCount)
  lines.push(
    tr('channel.desktop.project', {
      name,
      id: projectId,
      path: pathNote,
      summary,
    }),
  )
}

function appendConversations(lines: string[], conversations: Array<Record<string, unknown>>): void {
  for (const conversation of conversations) {
    const conversationId = String(conversation['conversation_id'] || 'unknown')
    const rawTitle = String(conversation['title'] || tr('channel.desktop.unnamed_conversation'))
      .trim()
      .split(/\s+/)
      .join(' ')
    const title =
      rawTitle.length <= CONVERSATION_TITLE_LIMIT
        ? rawTitle
        : `${rawTitle.slice(0, CONVERSATION_TITLE_LIMIT - 1)}…`
    const details: string[] = []
    const mode = conversation['mode']
    if (typeof mode === 'string' && mode && mode !== 'default') {
      details.push(mode)
    }
    const updatedAt = conversation['updated_at']
    if (typeof updatedAt === 'string' && updatedAt) {
      details.push(updatedAt.split('T', 1)[0] ?? updatedAt)
    }
    const suffix =
      details.length > 0
        ? tr('channel.desktop.conversation_details', { details: details.join(', ') })
        : ''
    lines.push(
      tr('channel.desktop.conversation', {
        id: conversationId,
        title,
        details: suffix,
      }),
    )
  }
}

function appendActorProjects(lines: string[], snapshot: Record<string, unknown>): void {
  const projects = asDictList(snapshot['projects'])
  const visible = recentProjects(projects)
  if (visible.length === 0) {
    lines.push(tr('channel.desktop.projects_none'))
    return
  }
  for (const [project, conversations] of visible) {
    appendProject(lines, project, conversations.length)
    appendConversations(lines, conversations)
  }
}

/**
 * Tracks connected CoWorker Desktop actors and renders their system-managed pinned context.
 * Matches Python `src/coworker/channels/stream/desktop/registry.py`.
 */
export class DesktopRegistry {
  private readonly shortTerm: PinnedContextSink
  private readonly dir: string
  private readonly actorsMap = new Map<string, DesktopActorState>()
  private connections = new Set<string>()
  private readonly details: DetailStore

  constructor(
    shortTerm: PinnedContextSink,
    registryDir: string,
    detailOptions?: DetailStoreOptions,
  ) {
    this.shortTerm = shortTerm
    this.dir = path.resolve(registryDir)
    this.details = new DetailStore(this.dir, detailOptions)
  }

  get actors(): Record<string, DesktopActorState> {
    const out: Record<string, DesktopActorState> = {}
    for (const [k, v] of this.actorsMap.entries()) {
      out[k] = v
    }
    return out
  }

  listActors(): DesktopActorState[] {
    return [...this.actorsMap.values()]
  }

  updateConnections(participantIds: Iterable<string>): void {
    this.connections = new Set(participantIds)
    for (const [key, actor] of [...this.actorsMap.entries()]) {
      if (!this.connections.has(actor.participant_id)) {
        this.actorsMap.delete(key)
      }
    }
    this.refreshPin()
  }

  /**
   * Validate and store a `desktop.actor.snapshot` payload.
   * Always returns `true` so even malformed snapshots are consumed rather than
   * leaking raw JSON into the agent inbox.
   */
  ingestSnapshot(payload: unknown, participantId: string): boolean {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return true
    }
    const rec = payload as Record<string, unknown>
    const desktopId = String(rec['desktop_id'] ?? '').trim()
    const actorId = String(rec['actor_id'] ?? '').trim()
    if (!desktopId || !isValidDesktopActorId(actorId)) {
      log.warn('Ignored invalid CoWorker Desktop actor snapshot')
      return true
    }
    const clientKind = optionalText(rec['client_kind'])
    const displayLabel = optionalText(rec['display_label'])
    const capabilities =
      rec['capabilities'] &&
      typeof rec['capabilities'] === 'object' &&
      !Array.isArray(rec['capabilities'])
        ? (rec['capabilities'] as Record<string, unknown>)
        : undefined
    const state: DesktopActorState = {
      desktop_id: desktopId,
      display_name: String(rec['display_name'] || desktopId),
      actor_id: actorId,
      participant_id: participantId,
      protocol_version: 1,
      ...(clientKind ? { client_kind: clientKind } : {}),
      ...(displayLabel ? { display_label: displayLabel } : {}),
      ...(capabilities ? { capabilities } : {}),
      snapshot: rec,
    }
    this.actorsMap.set(`${desktopId}:${actorId}`, state)
    this.persistState(state)
    this.refreshPin()
    return true
  }

  renderPinnedContext(): string {
    const lines: string[] = [...tr('channel.desktop.pin_intro').split(/\r?\n/), '']
    for (const desktopStates of groupByDesktop(this.actorsMap.values())) {
      lines.push(
        tr('channel.desktop.desktop', {
          name: desktopStates[0]!.display_name,
        }),
      )
      for (const state of desktopStates) {
        const label = state.display_label?.trim()
        if (label && label !== state.actor_id) {
          lines.push(
            tr('channel.desktop.actor_labeled', {
              actor: state.actor_id,
              label,
              participant: state.participant_id,
            }),
          )
        } else {
          lines.push(
            tr('channel.desktop.actor', {
              actor: state.actor_id,
              participant: state.participant_id,
            }),
          )
        }
        appendActorProjects(lines, state.snapshot)
      }
    }
    return lines.join('\n')
  }

  detailPath(key: string): string {
    return this.details.detailPath(key)
  }

  writeDetail(key: string, text: string): string {
    return this.details.writeDetail(key, text)
  }

  pruneDetails(nowMs?: number): void {
    this.details.prune(nowMs)
  }

  private persistState(state: DesktopActorState): void {
    // Dynamic actor IDs may contain `:` (a Windows path separator in alternate
    // data streams), so the on-disk segment is sanitized like detail keys.
    const dest = path.join(
      this.dir,
      safeDetailKey(state.desktop_id),
      safeDetailKey(state.actor_id),
      'latest.json',
    )
    atomicWriteJsonSync(dest, state.snapshot)
  }

  private refreshPin(): void {
    if (this.actorsMap.size === 0) {
      this.shortTerm.unpin(PIN_ID)
    } else {
      this.shortTerm.pin(PIN_ID, tr('channel.desktop.pin_label'), this.renderPinnedContext(), {
        systemManaged: true,
      })
    }
  }
}
