/**
 * The collaboration platform as a destination of `communicate`.
 *
 * No tool is added for it. An object of the platform is an address —
 * `space:<id>`, `obj:<module>:<space_id>:<object_id>`, `project:<id>:<id>`,
 * `proposal:<id>:<id>` — copied whole from `list_connections`, from a notice,
 * or from a projection, and the action asked of it is `extra.action` with the
 * rest of `extra` (or its `input`) as the parameters:
 *
 *     communicate(participant_id="obj:doc:spc_1:doc_1",
 *                 extra={"action": "doc.patch_blocks", "ops": [...], "mode": "direct"})
 *
 * Left without an action, an address answers what may be asked of it, or
 * what it is. `help` says what the CoWorker's account may do there and then,
 * and nothing it may not.
 *
 * A Space is one object with two natures. Its governance — who is in it, its
 * rooms, its tags — is `im-proto`'s, and the IM network answers for that at
 * the same address (`space.info`, `space.list_rooms`, …). Everything the
 * platform keeps beside it is answered here (`space.tree`, `space.search`,
 * `space.doc.create`, …). Which of the two answers is said by the action.
 */
import { tr } from '@coworker/i18n'
import type { CommunicateDispatchRequest, ConnectionSummary } from '../tools/communicateTools.js'
import { PAGE_CHAR_MAX } from '../tools/paginate.js'
import { ProjectionIntros } from './intros.js'
import {
  PlatformRefused,
  PlatformUnreachable,
  type PlatformCall,
  type PlatformTransport,
} from './transport.js'

const PLATFORM_PREFIX = /^(?:space|obj|project|proposal):/i
const SPACE_PREFIX = /^space:/i
/**
 * What the IM network answers for a Space — its governance, which is
 * `im-proto`'s — as `im-proto` lists the actions of a Space. The platform
 * leaves every one of these to it, at the same address.
 */
const IM_SPACE_ACTIONS: ReadonlySet<string> = new Set([
  'space.create',
  'space.info',
  'space.list_rooms',
  'space.members.list',
  'space.issue_invite',
  'space.leave',
  'space.tag.list',
  'space.tag.create',
  'space.tag.update',
  'space.tag.delete',
  'space.member.set_tags',
  'space.member.patch_tags',
  'space.room.create',
  'space.room.attach',
  'space.room.set_tags',
  'space.update_meta',
  'space.members.kick',
  'space.members.set_role',
  'space.transfer_owner',
  'space.settings',
  'space.migrate',
  'space.delete',
])
const HELP = 'help'
/** What an address answers when no action is asked of it. */
const READ_OF: Readonly<Record<string, string>> = {
  doc: 'doc.read',
  work: 'work.read',
  drive: 'drive.read',
  project: 'project.info',
  proposal: 'proposal.read',
}

/** How long an answer is, at most — what one tool response holds. */
const ANSWER_CHARS = PAGE_CHAR_MAX

/**
 * An answer that is longer than a response holds is cut, and says so. It is not paged
 * here in characters: a projection pages itself in blocks and items, and a list in
 * entries, and an offset of the platform's is not an offset into these characters.
 */
function bounded(answer: string): string {
  if (answer.length <= ANSWER_CHARS) return answer
  return `${answer.slice(0, ANSWER_CHARS)}\n${tr('platform.receipt.truncated', {
    total: String(answer.length),
    shown: String(ANSWER_CHARS),
  })}`
}

export interface PlatformSpaceSummary {
  space_id: string
  name: string
  role?: string
  /** The modules the Space has — of `doc`, `work`, `drive` — for the one line `list_connections` shows. */
  modules?: readonly string[]
}

export interface PlatformRouteDestination {
  host_domain?: string
  im_node_id?: string
  public_url?: string | null
}

export interface PlatformRouterOptions {
  transport: PlatformTransport
  /** Its Spaces, for `list_connections`. */
  listSpaces(): Promise<readonly PlatformSpaceSummary[]>
  intros?: ProjectionIntros
  /**
   * Resolves a Space's transport (by `space_id`, and optionally by migration destination after a
   * verified `409 space_host_mismatch` receipt). Falls back to `transport` when omitted or undefined.
   */
  resolveTransport?: (
    spaceId: string,
    destination?: PlatformRouteDestination,
  ) => PlatformTransport | undefined | Promise<PlatformTransport | undefined>
  /**
   * Verifies the signed migration receipt carried in a `409 space_host_mismatch` refusal before
   * updating the Space route table. If provided and returning `false`, no redirect is performed.
   */
  verifyMigrationReceipt?: (details: unknown) => boolean | Promise<boolean>
}

const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}

const text = (value: unknown): string | undefined =>
  typeof value === 'string' ? value : typeof value === 'number' ? String(value) : undefined

const compact = (value: unknown): string => {
  try {
    return JSON.stringify(value, null, 2) ?? ''
  } catch {
    return String(value)
  }
}

/** Whether an address is the platform's. */
export const isPlatformDestination = (value: string): boolean => PLATFORM_PREFIX.test(value.trim())

const actionOf = (request: CommunicateDispatchRequest): string => {
  const action = request.extra?.['action']
  return typeof action === 'string' ? action.trim() : ''
}

/**
 * Whether a request is the platform's to answer. A Space's address is the
 * platform's unless the action asked of it is one the IM network answers.
 */
export function claimsPlatform(request: CommunicateDispatchRequest): boolean {
  const target = request.participant_id.trim()
  if (!isPlatformDestination(target)) return false
  if (!SPACE_PREFIX.test(target)) return true
  const action = actionOf(request)
  return !action || !IM_SPACE_ACTIONS.has(action)
}

/** The address without the host a caller may have added to a Space's on first contact. */
const targetOf = (participantId: string): string => {
  const target = participantId.trim()
  return SPACE_PREFIX.test(target) ? target.replace(/@[^@]*$/, '') : target
}

const kindOf = (target: string): string => target.slice(0, target.indexOf(':')).toLowerCase()

/** `obj:<module>:…` names a module; the rest name what they are. */
const moduleOf = (target: string): string => {
  const kind = kindOf(target)
  if (kind !== 'obj') return kind
  const parts = target.split(':')
  return (parts[1] ?? '').toLowerCase()
}

/** The parameters of a call: `extra.input` when it is there, and otherwise everything in `extra` but the action. */
const inputOf = (
  extra: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined => {
  if (!extra) return undefined
  const nested = extra['input']
  if (
    record(nested) === nested &&
    nested !== null &&
    !Array.isArray(nested) &&
    Object.keys(nested).length
  )
    return nested as Record<string, unknown>
  const { action: _action, input: _input, ...rest } = extra
  return Object.keys(rest).length ? rest : undefined
}

/** What `help` answered, as lines. */
function renderHelp(help: unknown, target: string): string {
  const listed = record(help)
  const lines = [tr('platform.help.header', { target })]
  const actions = Array.isArray(listed['actions']) ? listed['actions'] : []
  if (actions.length === 0) lines.push(tr('platform.help.none'))
  for (const raw of actions) {
    const action = record(raw)
    const params = Array.isArray(action['params'])
      ? action['params'].map((param) => {
          const name = record(param)['name']
          return record(param)['required'] ? `${String(name)}` : `${String(name)}?`
        })
      : []
    lines.push(
      tr('platform.help.line', {
        action: String(action['name'] ?? ''),
        params: `${tr(action['writes'] ? 'platform.help.writes' : 'platform.help.reads')} · ${params.join(', ')}`,
      }),
    )
  }
  if (SPACE_PREFIX.test(target)) lines.push(tr('platform.help.im_actions'))
  return lines.join('\n')
}

/**
 * A string YAML reads back as the same string when it is written bare: no
 * whitespace or line break anywhere that matters, none of the marks a line of
 * YAML starts on, nothing in it that ends the value, and neither a number, a
 * date, nor one of YAML's own words. Anything else is written as JSON writes a
 * string, which YAML reads the same.
 */
const bare = (value: string): boolean =>
  value !== '' &&
  !/^[\s\-?:,[\]{}#&*!|>'"%@`]/.test(value) &&
  !/[\s:]/.test(value.slice(-1)) &&
  !/[\n\r\t]|: | #/.test(value) &&
  !/[\u0080-\u009F\u00A0\u1680\u2000-\u200F\u2028-\u202F\u205F\u2060-\u206F\u3000\uFEFF]/.test(
    value,
  ) &&
  !/^(?:true|false|null|yes|no|on|off|~)$/i.test(value) &&
  !/^[-+.?\d]/.test(value)

/** A value of a projection's frontmatter, as the one line of YAML that holds it. */
function fieldOf(value: unknown): string | undefined {
  if (value === null || value === undefined) return undefined
  if (typeof value === 'string') return bare(value) ? value : JSON.stringify(value)
  if (typeof value === 'object') return JSON.stringify(value)
  return typeof value === 'number' || typeof value === 'boolean' ? String(value) : undefined
}

/**
 * The frontmatter of a projection as a document keeps its own: a block of it
 * above the body, one field a line. A list or a record is written as JSON
 * writes it, which YAML reads the same. Nothing is said of a field that holds
 * nothing.
 */
function frontmatterOf(value: unknown): string {
  const lines: string[] = []
  for (const [key, field] of Object.entries(record(value))) {
    const said = fieldOf(field)
    if (said !== undefined) lines.push(`${bare(key) ? key : JSON.stringify(key)}: ${said}`)
  }
  return lines.length ? `---\n${lines.join('\n')}\n---` : ''
}

/**
 * A projection, as the CoWorker reads it: the notes of its module above it the
 * first time this context reads one; then the object as its host wrote it —
 * its frontmatter, and its body as Markdown, with nothing escaped or wrapped
 * around it; and, where the host cut the body, how the rest of it is asked for.
 */
function renderProjection(
  result: Record<string, unknown>,
  contextId: string,
  intros: ProjectionIntros,
): string {
  const notes = intros.take(contextId, String(result['module']))
  const body = result['body_markdown']
  // What says nothing of a body is not a projection, whatever module it names: it is said as it was answered.
  if (typeof body !== 'string') return [notes, compact(result)].filter(Boolean).join('\n\n')
  const parts = [notes, frontmatterOf(result['frontmatter']), body].filter(Boolean)
  if (result['truncated'] === true) {
    const offset = result['next_offset']
    parts.push(
      tr('platform.projection.more', {
        shown: String(body.length),
        total: typeof result['total_chars'] === 'number' ? String(result['total_chars']) : '?',
        // Where the rest is read from is the host's to say; failing that, it is from where the body stopped.
        offset: typeof offset === 'number' ? String(offset) : String(body.length),
      }),
    )
  }
  return parts.join('\n\n')
}

/**
 * One line saying what a write did, when what the platform answered says so;
 * otherwise that it was done, and what the platform answered.
 */
function receiptOf(action: string, target: string, result: unknown): string {
  const data = record(result)
  const uri = text(data['uri']) ?? target
  /** The first of these fields that is a number or text, as text. */
  const said = (...names: string[]): string | undefined => {
    for (const name of names) {
      const value = text(data[name])
      if (value !== undefined) return value
    }
    return undefined
  }
  const version = said('version')
  const line: string | undefined = (() => {
    if (action === 'doc.patch_blocks') {
      // What a patch says of itself: how many blocks it asked of, and which suggestion it opened, if any.
      const count =
        data['ops'] ?? (Array.isArray(data['block_ids']) ? data['block_ids'].length : undefined)
      const suggestion = said('suggestion_id')
      if (count === undefined || version === undefined) return undefined
      return suggestion
        ? tr('platform.receipt.doc_suggested', { id: suggestion, uri, count: String(count) })
        : tr('platform.receipt.doc_patched', { uri, version, count: String(count) })
    }
    if (action === 'work.create' || action === 'work.update' || action === 'work.transition') {
      const itemKey = said('item_key')
      const status = said('status')
      if (itemKey === undefined || status === undefined || version === undefined) return undefined
      return tr('platform.receipt.work_saved', {
        verb: tr(
          action === 'work.create'
            ? 'platform.receipt.work_verb_created'
            : 'platform.receipt.work_verb_updated',
        ),
        item_key: itemKey,
        uri,
        status,
        version,
      })
    }
    if (action === 'work.progress.upsert') {
      const run = record(data['run'])
      const step = record(data['step'])
      const runId = text(run['run_id'])
      if (runId === undefined) return undefined
      return tr('platform.receipt.progress', {
        uri,
        run_id: runId,
        step_label: text(step['label']) ?? text(run['phase_label']) ?? text(run['title']) ?? '',
        step_status: text(step['status']) ?? text(run['status']) ?? '',
      })
    }
    if (action.startsWith('proposal.')) {
      const status = said('status')
      if (status === undefined) return undefined
      // What a proposal touches: what its actions are about, and otherwise what it is about.
      const about = Array.isArray(data['actions'])
        ? data['actions']
            .map((action) => text(record(action)['target_uri']))
            .filter((value): value is string => value !== undefined)
        : []
      return tr('platform.receipt.proposal', {
        proposal_uri: uri,
        status_label: status,
        affected_uris: about.join(', ') || said('primary_uri') || '',
      })
    }
    return undefined
  })()
  if (line !== undefined) return line
  // What was done is not said in a line of its own: what the platform answered is.
  return bounded(`${tr('platform.receipt.done', { action, target })}\n${compact(result)}`)
}

/** A refusal, as the CoWorker can act on it. */
function refusalOf(error: unknown, action: string, target: string): string {
  if (error instanceof PlatformUnreachable)
    return tr('platform.receipt.unreachable', {
      timeout: `${error.timeoutMs}ms`,
      host: error.host,
    })
  if (!(error instanceof PlatformRefused)) throw error
  const details = error.details === undefined ? '' : compact(error.details)
  const generic = tr('platform.receipt.refused', {
    error: error.code,
    detail: details.slice(0, 400),
  })
  if (error.code === 'permission_denied')
    return tr('platform.receipt.denied', { action, uri: target })
  if (error.code === 'not_found') return tr('platform.receipt.not_found', { uri: target })
  // A Space that has moved: where it went is said, so that it is asked for there.
  if (error.code === 'space_host_mismatch') {
    const to = record(record(error.details)['to'])
    return tr('platform.receipt.moved', {
      uri: target,
      host: typeof to['host_domain'] === 'string' ? to['host_domain'] : '',
    })
  }
  if (error.code === 'space_migration_pending')
    return tr('platform.receipt.moving', { uri: target })
  // A Space that is only a chat: the platform is not on in it, and who governs it turns it on.
  if (
    error.code === 'host_capability_unavailable' &&
    record(error.details)['capability'] === 'platform_modules'
  )
    return tr('platform.receipt.not_enabled', { uri: target })
  if (
    error.code === 'block_or_version_conflict' ||
    error.code === 'version_conflict' ||
    error.status === 409
  )
    return tr('platform.receipt.conflicted', { error: error.code })
  return generic
}

/** Extracts the `space_id` segment from any canonical platform URI. */
const spaceIdOfTarget = (target: string): string | null => {
  const parts = target.split(':')
  const kind = (parts[0] ?? '').toLowerCase()
  if (kind === 'space' || kind === 'project' || kind === 'proposal') return parts[1] || null
  if (kind === 'obj') return parts[2] || null
  return null
}

export class PlatformRouter {
  private readonly intros: ProjectionIntros
  /** Cached per-Space transport overrides learned from multi-host resolution or verified 409 redirects. */
  private readonly routes = new Map<string, PlatformTransport>()

  constructor(private readonly options: PlatformRouterOptions) {
    this.intros = options.intros ?? new ProjectionIntros()
  }

  /** Where calls go, for a traffic record. */
  get where(): string {
    return this.options.transport.where
  }

  private async transportFor(spaceId: string | null): Promise<PlatformTransport> {
    if (!spaceId) return this.options.transport
    const cached = this.routes.get(spaceId)
    if (cached) return cached
    const resolved = await this.options.resolveTransport?.(spaceId)
    if (resolved) {
      this.routes.set(spaceId, resolved)
      return resolved
    }
    return this.options.transport
  }

  private async followRedirect(
    spaceId: string,
    previous: PlatformTransport,
    error: PlatformRefused,
  ): Promise<PlatformTransport | null> {
    if (error.code !== 'space_host_mismatch' || !this.options.resolveTransport) return null
    if (this.options.verifyMigrationReceipt) {
      const ok = await this.options.verifyMigrationReceipt(error.details)
      if (!ok) return null
    }
    const details = record(error.details)
    const to = record(details['to'])
    const destination: PlatformRouteDestination = {
      ...(typeof to['host_domain'] === 'string' ? { host_domain: to['host_domain'] } : {}),
      ...(typeof to['im_node_id'] === 'string' ? { im_node_id: to['im_node_id'] } : {}),
      ...(typeof to['public_url'] === 'string' || to['public_url'] === null
        ? { public_url: to['public_url'] as string | null }
        : {}),
    }
    const next = await this.options.resolveTransport(spaceId, destination)
    if (!next || next === previous) return null
    this.routes.set(spaceId, next)
    return next
  }

  async send(request: CommunicateDispatchRequest): Promise<string> {
    const target = targetOf(request.participant_id)
    const asked = actionOf(request)
    const action = asked || (SPACE_PREFIX.test(target) ? HELP : (READ_OF[moduleOf(target)] ?? HELP))
    const call: PlatformCall = { target, action, input: inputOf(request.extra) }
    const spaceId = spaceIdOfTarget(target)
    const transport = await this.transportFor(spaceId)
    let result: unknown
    try {
      result = await transport.run(call)
    } catch (error) {
      if (spaceId && error instanceof PlatformRefused && error.code === 'space_host_mismatch') {
        const redirected = await this.followRedirect(spaceId, transport, error)
        if (redirected) {
          try {
            result = await redirected.run(call)
          } catch (retryError) {
            return refusalOf(retryError, action, target)
          }
        } else {
          return refusalOf(error, action, target)
        }
      } else {
        return refusalOf(error, action, target)
      }
    }
    if (action === HELP) return renderHelp(result, target)
    const data = record(result)
    // A projection is paged by the platform, in its own units — blocks, items — and not in characters.
    if (typeof data['module'] === 'string')
      return bounded(renderProjection(data, request.actor ?? 'main', this.intros))
    return receiptOf(action, target, result)
  }

  /** Its Spaces, one line each: `list_connections` shows what there is, and `help` says what may be done. */
  async listConnections(): Promise<ConnectionSummary[]> {
    const spaces = await this.options.listSpaces()
    return spaces.map((space) => ({
      participant_id: `space:${space.space_id}`,
      channel: 'platform',
      kind: 'space',
      display_name: tr('platform.space.summary', {
        name: space.name,
        role: space.role ?? '',
        modules: space.modules?.join(', ') || '-',
      }),
      active: true,
      last_sent_at: null,
      last_received_at: null,
    }))
  }
}
