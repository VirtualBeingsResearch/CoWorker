/**
 * The `drive` of a Space: folders and files, and the versions of a file.
 *
 * A file is its content and nothing else. The content is kept by the blob
 * store under the hash of its bytes, so two files with the same bytes are one
 * blob, a new version is one more blob, and a Space that moves to another
 * host can have its files checked byte for byte. The row says which hash the
 * file is now, and every hash it has been.
 *
 * A folder states a rule for itself and for what is inside it, down to the
 * next folder that states a rule of its own. A folder that states none is
 * seen by whoever may see what it is in, and at the root that is every member.
 *
 * A name is one path segment and nothing more. It cannot say `..`, it cannot
 * hold a separator or a control character, and it cannot be a name a host
 * would write somewhere else than where it was put.
 */
import { accountHandle, type ActorContext } from '../account.js'
import { PLATFORM_EVENT } from '../events.js'
import { PlatformError } from '../errors.js'
import { newDriveNodeId } from '../ids.js'
import type {
  CanonicalProjection,
  ObjectCardSummary,
  PlatformModuleContext,
  ProjectionOptions,
} from '../kernel/modules.js'
import { paginate, referenceSections } from '../kernel/modules.js'
import type { GraphEdge } from '../kernel/graph.js'
import { effectivePermissions, type EvaluationInput } from '../permission/evaluator.js'
import {
  permissionImplies,
  type PermissionContainer,
  type PermissionLevel,
  type SpaceSnapshot,
  type TagMatchMode,
} from '../permission/model.js'
import type { ContainerPermission } from '../storage/documents.js'
import {
  type DriveNodeRecord,
  type DriveNodeVersion,
  type ExternalLinkRecord,
} from '../storage/drive.js'
import { SHA256_PATTERN } from '../storage/blob.js'
import { searchTokens } from '../tokenizer.js'
import { objectUri, parseObjectUri, spaceUri, withoutRoutingHint } from '../uri.js'
import {
  CONTAINER_PERMISSIONS,
  listOf,
  needed,
  oneOf,
  optional,
  recordOf,
  text,
} from '../work/shared.js'
import type { AccessInput } from '../work/projects.js'

/** How much a Space's drive holds, and how much of a file is read as text. */
export interface DriveLimits {
  maxFileBytes: number
  maxSpaceBytes: number
  maxTextBytes: number
}

export const DEFAULT_DRIVE_LIMITS: DriveLimits = {
  maxFileBytes: 100 * 1024 * 1024,
  maxSpaceBytes: 1024 * 1024 * 1024,
  maxTextBytes: 256 * 1024,
}

const NAME_MAX = 255
const MIME_MAX = 255
const MIME = /^[a-zA-Z0-9!#$&^_.+-]+\/[a-zA-Z0-9!#$&^_.+-]+$/
/** Names a host would write somewhere else than in their folder. */
const RESERVED = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i
const INVISIBLE = /[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/

/** Whether a name holds a path separator or a control character: either is how a path is written, and not a name. */
const unwritable = (name: string): boolean =>
  [...name].some((character) => {
    const code = character.charCodeAt(0)
    return code < 0x20 || code === 0x7f || character === '/' || character === '\\'
  })

/** Reads the name of a node. It is one path segment, as every host would write it. */
export function readNodeName(value: unknown): string {
  if (typeof value !== 'string') throw PlatformError.invalid('name', 'not_text')
  const name = value.normalize('NFC')
  if (!name.length || name.length > NAME_MAX) throw PlatformError.invalid('name', 'not_a_name')
  // `.` and `..` are where a path already is, and not a name.
  if (name === '.' || name === '..') throw PlatformError.invalid('name', 'not_a_name')
  if (unwritable(name)) throw PlatformError.invalid('name', 'not_a_name')
  if (INVISIBLE.test(name)) throw PlatformError.invalid('name', 'invisible_characters')
  // A space or a dot at either end is taken off by some hosts, and the name would not be found again.
  if (name !== name.trim() || /[. ]$/.test(name)) throw PlatformError.invalid('name', 'not_a_name')
  if (RESERVED.test(name)) throw PlatformError.invalid('name', 'reserved')
  return name
}

/** Reads a media type: a type and a subtype, and nothing that could be read as a header. */
export function readMimeType(value: unknown): string | null {
  if (value === undefined || value === null || value === '') return null
  const mime = text(value, 'mime_type', MIME_MAX).trim().toLowerCase()
  if (!MIME.test(mime)) throw PlatformError.invalid('mime_type', 'not_a_media_type')
  return mime
}

export interface CreateFolderInput extends AccessInput {
  space_id: string
  parent_id?: unknown
  name: unknown
}

export interface UploadInput {
  space_id: string
  parent_id?: unknown
  name: unknown
  data: Uint8Array
  mime_type?: unknown
}

/** A file made from content the Space already keeps, such as an attachment that arrived in a chat. */
export interface ArchiveInput {
  space_id: string
  parent_id?: unknown
  name: unknown
  sha256: unknown
  mime_type?: unknown
  /** The object the file came from, such as the message it was attached to. */
  source_uri?: unknown
}

export interface UpdateNodeInput extends AccessInput {
  name?: unknown
  parent_id?: unknown
}

export interface NodeLinks {
  edges: GraphEdge[]
  external: ExternalLinkRecord[]
}

/** Whether a folder states a rule of its own, which then stands for what is inside it too. */
const statesRule = (node: DriveNodeRecord): boolean =>
  node.access_tags.length > 0 ||
  node.default_member_permission !== 'edit' ||
  Object.keys(node.tag_permissions).length > 0

const tooLarge = (limit: 'file' | 'space', maxBytes: number): PlatformError =>
  new PlatformError('payload_too_large', { details: { limit, max_bytes: maxBytes } })

/** The container rule of a node, and the nodes a grant on which reaches it. */
interface Place {
  container: PermissionContainer
  within: string[]
}

/** A size as it is written everywhere the same way: `12 B`, `12.5 KB`, `1.25 MB`. */
export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let size = bytes
  let unit = 0
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024
    unit += 1
  }
  return `${Number(size.toFixed(1))} ${units[unit]}`
}

const TEXTUAL = new Set([
  'application/json',
  'application/xml',
  'application/javascript',
  'application/typescript',
  'application/x-yaml',
  'application/yaml',
  'application/toml',
  'application/sql',
  'application/graphql',
  'application/xhtml+xml',
  'image/svg+xml',
])

/** Whether a file's bytes are read as text. */
export function isTextual(mimeType: string | null, bytes: Uint8Array): boolean {
  if (mimeType) return mimeType.startsWith('text/') || TEXTUAL.has(mimeType)
  // With no media type said, the bytes are looked at: text holds no NUL and decodes as UTF-8.
  if (bytes.includes(0)) return false
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    return true
  } catch {
    return false
  }
}

/** The first bytes that say what a file is, for a file that came without a media type. */
function sniff(bytes: Uint8Array): string | null {
  const at = (offset: number, of: number[]) =>
    of.every((byte, index) => bytes[offset + index] === byte)
  if (at(0, [0x89, 0x50, 0x4e, 0x47])) return 'image/png'
  if (at(0, [0xff, 0xd8, 0xff])) return 'image/jpeg'
  if (at(0, [0x47, 0x49, 0x46, 0x38])) return 'image/gif'
  if (at(0, [0x25, 0x50, 0x44, 0x46])) return 'application/pdf'
  if (at(0, [0x50, 0x4b, 0x03, 0x04]) || at(0, [0x50, 0x4b, 0x05, 0x06])) return 'application/zip'
  return isTextual(null, bytes) ? 'text/plain' : null
}

export class DriveService {
  private readonly limits: DriveLimits
  private readonly now: () => Date

  constructor(
    private readonly ctx: PlatformModuleContext,
    options: { limits?: Partial<DriveLimits>; now?: () => Date } = {},
  ) {
    this.limits = { ...DEFAULT_DRIVE_LIMITS, ...options.limits }
    this.now = options.now ?? ctx.now
  }

  // ---- What an account may do --------------------------------------------

  private async space(spaceId: string): Promise<SpaceSnapshot> {
    const space = await this.ctx.spaces.space(spaceId)
    if (!space) throw new PlatformError('not_found')
    return space
  }

  private containerOf(node: DriveNodeRecord | null, spaceId: string): PermissionContainer {
    return node
      ? {
          uri: objectUri('drive', spaceId, node.node_id),
          access_tags: node.access_tags,
          tag_match_mode: node.tag_match_mode,
          default_member_permission: node.default_member_permission,
          tag_permissions: node.tag_permissions,
        }
      : {
          // The root of the drive is the Space's own: every member may edit.
          uri: spaceUri(spaceId),
          access_tags: [],
          tag_match_mode: 'any',
          default_member_permission: 'edit',
          tag_permissions: {},
        }
  }

  /** The node, when it is this Space's. Anything else is not found. */
  async node(spaceId: string, nodeId: string): Promise<DriveNodeRecord> {
    const node = await this.ctx.repos.drive.getNode(nodeId)
    if (!node || node.space_id !== spaceId) throw new PlatformError('not_found')
    return node
  }

  /** Where a node hangs: the nearest folder up from it, itself included, that states a rule; else the root. */
  private async place(node: DriveNodeRecord | null, spaceId: string): Promise<Place> {
    if (!node) return { container: this.containerOf(null, spaceId), within: [] }
    const chain = [node, ...(await this.ctx.repos.drive.ancestors(node.node_id))]
    const ruler = chain.find(statesRule)
    const within = chain.slice(0, ruler ? chain.indexOf(ruler) + 1 : chain.length)
    return {
      container: this.containerOf(ruler ?? null, spaceId),
      within: within.map(({ node_id }) => objectUri('drive', spaceId, node_id)),
    }
  }

  private async question(
    actor: ActorContext,
    spaceId: string,
    node: DriveNodeRecord | null,
    required: PermissionLevel,
  ): Promise<EvaluationInput | null> {
    const space = await this.ctx.spaces.space(spaceId)
    if (!space) return null
    const { container, within } = await this.place(node, spaceId)
    return {
      actor,
      space,
      container,
      object_chain: within,
      grants: await this.ctx.repos.grants.list(spaceId),
      required,
    }
  }

  /** Whether the account may do what needs `required` with a node, or with the root of the drive when `nodeId` is `null`. */
  async may(
    actor: ActorContext,
    spaceId: string,
    nodeId: string | null,
    required: PermissionLevel,
  ): Promise<boolean> {
    const node = nodeId === null ? null : ((await this.ctx.repos.drive.getNode(nodeId)) ?? null)
    // A node of another Space is nobody's here.
    if (node && node.space_id !== spaceId) return false
    const question = await this.question(actor, spaceId, node, required)
    if (!question) return false
    for (const level of effectivePermissions(question))
      if (permissionImplies(level, required)) return true
    return false
  }

  private async need(
    actor: ActorContext,
    spaceId: string,
    nodeId: string | null,
    required: PermissionLevel,
  ): Promise<void> {
    if (!(await this.may(actor, spaceId, nodeId, required))) throw PlatformError.denied(required)
  }

  /** Folder access-control rules are Space-governance policy and require Space admin/owner. */
  private requireAdmin(actor: ActorContext, space: SpaceSnapshot): void {
    const held = effectivePermissions({
      actor,
      space,
      container: this.containerOf(null, space.space_id),
      grants: [],
      required: 'admin',
    })
    if (!held.has('admin')) throw PlatformError.denied('admin')
  }

  /** Reads the rule of a folder as a caller sent it. */
  private readAccess(space: SpaceSnapshot, input: AccessInput) {
    const tag_permissions: Record<string, PermissionLevel> = {}
    const given = recordOf(input.tag_permissions, 'tag_permissions')
    const levels: readonly string[] = ['view', 'comment', 'suggest', 'edit', 'approve']
    for (const [tag, level] of Object.entries(given)) {
      if (!space.tags.some(({ tag_id }) => tag_id === tag))
        throw PlatformError.invalid('tag_permissions', 'unknown_tag')
      if (typeof level !== 'string' || !levels.includes(level))
        throw PlatformError.invalid(`tag_permissions.${tag}`, 'unknown_value')
      tag_permissions[tag] = level as PermissionLevel
    }
    const tags = listOf(input.access_tags, 'access_tags')
    for (const tag of tags)
      if (typeof tag !== 'string' || !space.tags.some(({ tag_id }) => tag_id === tag))
        throw PlatformError.invalid('access_tags', 'unknown_tag')
    return {
      access_tags: [...new Set(tags as string[])],
      tag_match_mode: oneOf(
        input.tag_match_mode,
        ['any', 'all'],
        'tag_match_mode',
        'any',
      ) as TagMatchMode,
      default_member_permission: oneOf(
        input.default_member_permission,
        CONTAINER_PERMISSIONS,
        'default_member_permission',
        'edit',
      ) as ContainerPermission,
      tag_permissions,
    }
  }

  // ---- Folders and files --------------------------------------------------

  /** The folder a node goes into. The root when `parentId` is left out or `null`. */
  private async parent(spaceId: string, value: unknown): Promise<DriveNodeRecord | null> {
    if (value === undefined || value === null) return null
    const parent = await this.node(spaceId, text(value, 'parent_id', 64))
    if (parent.kind !== 'folder') throw PlatformError.invalid('parent_id', 'not_a_folder')
    return parent
  }

  /** Says that a name is free among its siblings, before anything is written under it. */
  private async free(parent: DriveNodeRecord | null, spaceId: string, name: string): Promise<void> {
    if (await this.ctx.repos.drive.childNamed(spaceId, parent ? parent.node_id : null, name))
      throw new PlatformError('block_or_version_conflict', { details: { name: 'taken' } })
  }

  /** Makes a folder. Whoever may edit where it goes may. */
  async createFolder(actor: ActorContext, input: CreateFolderInput): Promise<DriveNodeRecord> {
    const spaceId = text(input.space_id, 'space_id', 64)
    const space = await this.space(spaceId)
    const parent = await this.parent(spaceId, input.parent_id)
    await this.need(actor, spaceId, parent ? parent.node_id : null, 'edit')
    const name = readNodeName(input.name)
    await this.free(parent, spaceId, name)
    const access = this.readAccess(space, input)
    if (
      access.access_tags.length > 0 ||
      access.tag_match_mode !== 'any' ||
      access.default_member_permission !== 'edit' ||
      Object.keys(access.tag_permissions).length > 0
    )
      this.requireAdmin(actor, space)
    const at = this.now().toISOString()
    const node: DriveNodeRecord = {
      node_id: newDriveNodeId(),
      space_id: spaceId,
      parent_id: parent ? parent.node_id : null,
      kind: 'folder',
      name,
      mime_type: null,
      size_bytes: 0,
      latest_sha256: null,
      version: 1,
      ...access,
      search_tokens: searchTokens(name),
      created_by: actor.account_id,
      updated_by: actor.account_id,
      created_at: at,
      updated_at: at,
    }
    await this.ctx.after.run(async (schedule) => {
      await this.ctx.repos.drive.putNode(node)
      await this.ctx.audit.record({
        actor,
        space_id: spaceId,
        action: 'drive.folder.create',
        target_uri: nodeUri(spaceId, node.node_id),
        after: JSON.stringify({ name, parent_id: node.parent_id }),
      })
      schedule(() => this.tell(actor, node, { created: true }))
    })
    return node
  }

  /** Stores a file. Whoever may edit where it goes may. The same bytes stored twice are one blob. */
  async upload(actor: ActorContext, input: UploadInput): Promise<DriveNodeRecord> {
    const spaceId = text(input.space_id, 'space_id', 64)
    const space = await this.space(spaceId)
    const parent = await this.parent(spaceId, input.parent_id)
    await this.need(actor, spaceId, parent ? parent.node_id : null, 'edit')
    const name = readNodeName(input.name)
    await this.free(parent, spaceId, name)
    if (!(input.data instanceof Uint8Array)) throw PlatformError.invalid('data', 'not_bytes')
    this.fitsFile(input.data.byteLength)
    await this.roomFor(spaceId, input.data.byteLength)
    return this.keep(
      actor,
      space,
      parent,
      name,
      input.data,
      input.mime_type === undefined ? undefined : readMimeType(input.mime_type),
      null,
    )
  }

  /** Refuses a file larger than a file may be. */
  private fitsFile(bytes: number): void {
    if (bytes > this.limits.maxFileBytes) throw tooLarge('file', this.limits.maxFileBytes)
  }

  /** Refuses what would take the Space's drive past what it may hold. `added` may be negative, when a version replaces a larger one. */
  private async roomFor(spaceId: string, added: number): Promise<void> {
    const used = await this.ctx.repos.drive.usage(spaceId)
    if (used + added > this.limits.maxSpaceBytes)
      throw new PlatformError('payload_too_large', {
        details: { limit: 'space', max_bytes: this.limits.maxSpaceBytes, used_bytes: used },
      })
  }

  /**
   * Writes the blob, the node and its first version. The blob is written
   * first: a row that names content is never ahead of the content. A file
   * states no rule of its own: it is seen by whoever may see the folder it is in.
   */
  private async keep(
    actor: ActorContext,
    space: SpaceSnapshot,
    parent: DriveNodeRecord | null,
    name: string,
    data: Uint8Array,
    /** `undefined` when nobody said what the file is, and its first bytes are looked at. */
    mimeType: string | null | undefined,
    sourceUri: string | null,
  ): Promise<DriveNodeRecord> {
    const spaceId = space.space_id
    const blob = await this.ctx.repos.blobs.put(
      spaceId,
      data,
      mimeType === undefined ? sniff(data) : mimeType,
    )
    const at = this.now().toISOString()
    const node: DriveNodeRecord = {
      node_id: newDriveNodeId(),
      space_id: spaceId,
      parent_id: parent ? parent.node_id : null,
      kind: 'file',
      name,
      mime_type: blob.media_type,
      size_bytes: blob.size,
      latest_sha256: blob.sha256,
      version: 1,
      access_tags: [],
      tag_match_mode: 'any',
      default_member_permission: 'edit',
      tag_permissions: {},
      search_tokens: searchTokens(name),
      created_by: actor.account_id,
      updated_by: actor.account_id,
      created_at: at,
      updated_at: at,
    }
    await this.ctx.after.run(async (schedule) => {
      await this.ctx.repos.drive.putNode(node)
      await this.wroteVersion(
        node,
        1,
        blob.sha256,
        blob.size,
        blob.media_type,
        actor.account_id,
        at,
      )
      // What the file was made from is linked to it.
      if (sourceUri)
        await this.ctx.references.index({
          space_id: spaceId,
          source_uri: nodeUri(spaceId, node.node_id),
          text: sourceUri,
          relation: 'derived_from',
          created_by: actor.account_id,
        })
      await this.ctx.audit.record({
        actor,
        space_id: spaceId,
        action: 'drive.file.create',
        target_uri: nodeUri(spaceId, node.node_id),
        after: JSON.stringify({
          name,
          sha256: blob.sha256,
          size_bytes: blob.size,
          mime_type: blob.media_type,
        }),
      })
      schedule(() => this.tell(actor, node, { created: true }))
    })
    return node
  }

  private async wroteVersion(
    node: DriveNodeRecord,
    version: number,
    sha256: string,
    sizeBytes: number,
    mimeType: string | null,
    by: string,
    at: string,
  ): Promise<void> {
    const uri = nodeUri(node.space_id, node.node_id)
    await this.ctx.repos.blobs.retain(node.space_id, sha256, uri)
    const row: DriveNodeVersion = {
      node_id: node.node_id,
      version,
      sha256,
      size_bytes: sizeBytes,
      mime_type: mimeType,
      uploaded_by: by,
      created_at: at,
    }
    await this.ctx.repos.drive.putVersion(row)
  }

  /**
   * Makes a file from content the Space already keeps, by the hash of its
   * bytes: an attachment that arrived in a chat becomes a file of the drive
   * without being sent again. Whoever may edit where it goes may.
   */
  async archiveFromIm(actor: ActorContext, input: ArchiveInput): Promise<DriveNodeRecord> {
    const spaceId = text(input.space_id, 'space_id', 64)
    const space = await this.space(spaceId)
    const parent = await this.parent(spaceId, input.parent_id)
    await this.need(actor, spaceId, parent ? parent.node_id : null, 'edit')
    const name = readNodeName(input.name)
    await this.free(parent, spaceId, name)
    const digest = needed(input.sha256, 'sha256', 64).toLowerCase()
    if (!SHA256_PATTERN.test(digest)) throw PlatformError.invalid('sha256', 'not_a_sha256')
    const sourceUri = optional(input.source_uri, 'source_uri', 256)
    if (sourceUri) {
      const parsedSource = parseObjectUri(withoutRoutingHint(sourceUri))
      if (parsedSource) {
        if (parsedSource.space_id !== spaceId)
          throw PlatformError.invalid('source_uri', 'not_in_this_space')
        if (!(await this.ctx.access.can(actor, sourceUri, 'view').catch(() => false)))
          throw PlatformError.denied('view')
      }
    }
    // Only content the Space already keeps can be made a file of it.
    const blob = (await this.ctx.repos.blobs.stat(spaceId, digest)) ?? null
    if (!blob) throw PlatformError.invalid('sha256', 'not_uploaded')
    // If existing objects already hold this blob in the Space, the caller must be able to view
    // at least one holder; otherwise a restricted file's bytes could be copied by guessing its hash.
    const holders = await this.ctx.db.all(
      'SELECT object_uri FROM blob_refs WHERE space_id = ? AND sha256 = ?',
      [spaceId, digest],
    )
    if (holders.length > 0) {
      let readable = false
      for (const row of holders) {
        const uri = String(row['object_uri'] ?? '')
        if (uri && (await this.ctx.access.can(actor, uri, 'view').catch(() => false))) {
          readable = true
          break
        }
      }
      if (!readable) throw PlatformError.invalid('sha256', 'not_uploaded')
    }
    const bytes = await this.ctx.repos.blobs.read(spaceId, digest)
    if (!bytes) throw new PlatformError('internal_error')
    // What is already kept is not sent again, and it is the Space's drive that now holds it.
    this.fitsFile(bytes.byteLength)
    await this.roomFor(spaceId, bytes.byteLength)
    return this.keep(actor, space, parent, name, bytes, blob.media_type, sourceUri)
  }

  /** Gives a file a new version. The versions before it stay, each by the hash of its bytes. */
  async newVersion(
    actor: ActorContext,
    nodeId: string,
    input: { space_id?: string; data: Uint8Array; mime_type?: unknown },
  ): Promise<DriveNodeRecord> {
    const node = await this.nodeOf(nodeId)
    if (input.space_id !== undefined && node.space_id !== input.space_id)
      throw new PlatformError('not_found')
    await this.need(actor, node.space_id, node.node_id, 'edit')
    if (node.kind !== 'file') throw PlatformError.invalid('node_id', 'not_a_file')
    if (!(input.data instanceof Uint8Array)) throw PlatformError.invalid('data', 'not_bytes')
    this.fitsFile(input.data.byteLength)
    await this.roomFor(node.space_id, input.data.byteLength - node.size_bytes)
    // A version that says what the file is says it; one that does not leaves it as the file was.
    const media = input.mime_type === undefined ? node.mime_type : readMimeType(input.mime_type)
    const blob = await this.ctx.repos.blobs.put(
      node.space_id,
      input.data,
      media ?? sniff(input.data),
    )
    const at = this.now().toISOString()
    return this.ctx.after.run(async (schedule) => {
      const changed: DriveNodeRecord = {
        ...node,
        mime_type: blob.media_type,
        size_bytes: blob.size,
        latest_sha256: blob.sha256,
        version: node.version + 1,
        updated_by: actor.account_id,
        updated_at: at,
      }
      await this.ctx.repos.drive.putNode(changed)
      await this.wroteVersion(
        node,
        changed.version,
        blob.sha256,
        blob.size,
        blob.media_type,
        actor.account_id,
        at,
      )
      await this.ctx.audit.record({
        actor,
        space_id: node.space_id,
        action: 'drive.file.version',
        target_uri: nodeUri(node.space_id, node.node_id),
        before: JSON.stringify({ version: node.version, sha256: node.latest_sha256 }),
        after: JSON.stringify({ version: changed.version, sha256: blob.sha256 }),
      })
      schedule(() => this.tell(actor, changed, { version: changed.version }))
      return changed
    })
  }

  /** Renames a node, moves it, or changes the rule a folder states. */
  async update(
    actor: ActorContext,
    nodeId: string,
    input: UpdateNodeInput,
  ): Promise<DriveNodeRecord> {
    const node = await this.nodeOf(nodeId)
    await this.need(actor, node.space_id, node.node_id, 'edit')
    const space = await this.space(node.space_id)
    const name = input.name === undefined ? node.name : readNodeName(input.name)
    const parent =
      input.parent_id === undefined
        ? ((await this.ctx.repos.drive.getNode(node.parent_id ?? '')) ?? null)
        : await this.parent(node.space_id, input.parent_id)
    if (parent && parent.space_id !== node.space_id) throw new PlatformError('not_found')
    // A folder is not put inside itself, nor inside anything that is inside it.
    if (node.kind === 'folder' && parent) {
      const up = [parent, ...(await this.ctx.repos.drive.ancestors(parent.node_id))]
      if (up.some(({ node_id }) => node_id === node.node_id))
        throw PlatformError.invalid('parent_id', 'inside_itself')
    }
    const parentId = parent ? parent.node_id : null
    // Moving a node into another folder requires edit permission on the destination folder as well.
    if (parentId !== node.parent_id) await this.need(actor, node.space_id, parentId, 'edit')
    // A name is free where the node goes, and only looked for where it does not already stand.
    if (name !== node.name || parentId !== node.parent_id)
      await this.free(parent, node.space_id, name)
    const at = this.now().toISOString()
    const rule =
      node.kind === 'folder' &&
      (input.access_tags !== undefined ||
        input.tag_match_mode !== undefined ||
        input.default_member_permission !== undefined ||
        input.tag_permissions !== undefined)
        ? this.readAccess(space, {
            access_tags: input.access_tags === undefined ? node.access_tags : input.access_tags,
            tag_match_mode:
              input.tag_match_mode === undefined ? node.tag_match_mode : input.tag_match_mode,
            default_member_permission:
              input.default_member_permission === undefined
                ? node.default_member_permission
                : input.default_member_permission,
            tag_permissions:
              input.tag_permissions === undefined ? node.tag_permissions : input.tag_permissions,
          })
        : null
    if (rule) this.requireAdmin(actor, space)
    const changed: DriveNodeRecord = {
      ...node,
      name,
      parent_id: parentId,
      ...(rule ?? {}),
      search_tokens: searchTokens(name),
      updated_by: actor.account_id,
      updated_at: at,
    }
    await this.ctx.after.run(async (schedule) => {
      await this.ctx.repos.drive.putNode(changed)
      await this.ctx.audit.record({
        actor,
        space_id: node.space_id,
        action: 'drive.node.update',
        target_uri: nodeUri(node.space_id, node.node_id),
        before: JSON.stringify({ name: node.name, parent_id: node.parent_id }),
        after: JSON.stringify({ name, parent_id: parentId }),
      })
      schedule(() => this.tell(actor, changed, rule ? { rule: true } : {}))
    })
    return changed
  }

  /** Removes a node. A folder takes what is inside it with it. Every version of a file stops holding its blob. */
  async remove(actor: ActorContext, nodeId: string): Promise<{ removed: number }> {
    const node = await this.nodeOf(nodeId)
    await this.need(actor, node.space_id, node.node_id, 'edit')
    const nodes = await this.subtree(node)
    await this.ctx.after.run(async (schedule) => {
      for (const each of nodes) {
        const uri = nodeUri(each.space_id, each.node_id)
        for (const version of await this.ctx.repos.drive.listVersions(each.node_id))
          await this.ctx.repos.blobs.release(each.space_id, version.sha256, uri)
        await this.ctx.graph.remove(each.space_id, uri)
        await this.ctx.repos.externalLinks.deleteForObject(each.space_id, uri)
      }
      await this.ctx.repos.drive.deleteNode(node.space_id, node.node_id)
      await this.ctx.audit.record({
        actor,
        space_id: node.space_id,
        action: 'drive.node.delete',
        target_uri: nodeUri(node.space_id, node.node_id),
        before: JSON.stringify({ name: node.name, kind: node.kind, removed: nodes.length }),
      })
      schedule(() => this.tell(actor, node, { deleted: true, removed: nodes.length }))
    })
    return { removed: nodes.length }
  }

  /** A node and everything inside it. */
  private async subtree(node: DriveNodeRecord): Promise<DriveNodeRecord[]> {
    const nodes = [node]
    for (const child of await this.ctx.repos.drive.listChildren(node.space_id, node.node_id))
      nodes.push(...(await this.subtree(child)))
    return nodes
  }

  // ---- Reading -----------------------------------------------------------

  /** What is directly inside a folder, or in the root, for an account that may see each. */
  async list(
    actor: ActorContext,
    input: { space_id: string; parent_id?: string | null },
  ): Promise<DriveNodeRecord[]> {
    const spaceId = text(input.space_id, 'space_id', 64)
    await this.space(spaceId)
    const parent = await this.parent(spaceId, input.parent_id ?? null)
    await this.need(actor, spaceId, parent ? parent.node_id : null, 'view')
    const children = await this.ctx.repos.drive.listChildren(
      spaceId,
      parent ? parent.node_id : null,
    )
    const seen = await Promise.all(
      children.map((child) => this.may(actor, spaceId, child.node_id, 'view')),
    )
    // A folder the account may not see is left out, and so is everything in it.
    return children.filter((_, at) => seen[at])
  }

  private async nodeOf(nodeId: string): Promise<DriveNodeRecord> {
    const node = await this.ctx.repos.drive.getNode(nodeId)
    if (!node) throw new PlatformError('not_found')
    return node
  }

  /** The node, for an account that may see it. */
  async get(actor: ActorContext, nodeId: string): Promise<DriveNodeRecord> {
    const node = await this.nodeOf(nodeId)
    await this.need(actor, node.space_id, node.node_id, 'view')
    return node
  }

  /** Every version a file has had. */
  async versions(actor: ActorContext, nodeId: string): Promise<DriveNodeVersion[]> {
    const node = await this.get(actor, nodeId)
    return this.ctx.repos.drive.listVersions(node.node_id)
  }

  /** The bytes of a file's latest version, or `null` when the content is not where the row says. */
  async content(
    actor: ActorContext,
    nodeId: string,
  ): Promise<{ node: DriveNodeRecord; bytes: Uint8Array | null }> {
    const node = await this.get(actor, nodeId)
    if (node.kind !== 'file' || !node.latest_sha256)
      throw PlatformError.invalid('node_id', 'not_a_file')
    return {
      node,
      bytes: (await this.ctx.repos.blobs.read(node.space_id, node.latest_sha256)) ?? null,
    }
  }

  /** What refers to the node, what it refers to, and what it has to do with other systems. */
  async links(actor: ActorContext, nodeId: string): Promise<NodeLinks> {
    const node = await this.get(actor, nodeId)
    const edges = await this.ctx.graph.graph(
      node.space_id,
      nodeUri(node.space_id, node.node_id),
      (other) => this.ctx.access.can(actor, other, 'view').catch(() => false),
    )
    return {
      edges,
      external: await this.ctx.repos.externalLinks.list(
        node.space_id,
        nodeUri(node.space_id, node.node_id),
      ),
    }
  }

  // ---- As every collaborator reads it ------------------------------------

  /** The node as every collaborator reads it. A text file is its words; any other file is what is known about it. */
  async project(
    actor: ActorContext,
    uri: string,
    options: ProjectionOptions = {},
  ): Promise<CanonicalProjection> {
    const node = await this.owned(actor, uri, 'view')
    const canonical = nodeUri(node.space_id, node.node_id)
    const parts: string[] = []
    if (node.kind === 'folder') {
      const children = await this.list(actor, { space_id: node.space_id, parent_id: node.node_id })
      for (const child of children) {
        parts.push(`<!-- node:${child.node_id} -->`)
        parts.push(
          child.kind === 'folder'
            ? `- folder ${child.name}`
            : `- file ${child.name} size_bytes=${child.size_bytes} mime_type=${child.mime_type ?? '-'} version=${child.version}`,
        )
      }
    } else {
      const bytes = (await this.ctx.repos.blobs.read(node.space_id, node.latest_sha256!)) ?? null
      // A small text file is read as it is. A large one, or any other file, is named by what is known about it.
      if (bytes && bytes.byteLength <= this.limits.maxTextBytes && isTextual(node.mime_type, bytes))
        parts.push(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
      else
        parts.push(
          `<!-- binary size_bytes=${node.size_bytes} sha256=${node.latest_sha256 ?? '-'} -->`,
        )
    }
    for (const section of await referenceSections(this.ctx, actor, canonical, options.include))
      parts.push(section)
    return {
      object_uri: canonical,
      module: 'drive',
      version: node.version,
      etag: `v${node.version}`,
      frontmatter: {
        uri: canonical,
        kind: node.kind,
        name: node.name,
        mime_type: node.mime_type,
        size_bytes: node.size_bytes,
        version: node.version,
        sha256: node.latest_sha256,
        parent_id: node.parent_id,
        access_tags: node.access_tags,
        created_at: node.created_at,
        updated_at: node.updated_at,
        updated_by: await this.handle(node.updated_by),
      },
      mode: 'full',
      ...paginate(parts.join('\n'), options),
    }
  }

  /** What a reference to the node shows. */
  async card(actor: ActorContext, uri: string): Promise<ObjectCardSummary> {
    const object = parseObjectUri(withoutRoutingHint(uri))
    const node =
      object && object.module === 'drive'
        ? await this.ctx.repos.drive.getNode(object.object_id)
        : undefined
    // An account that may not see the node is told nothing about it but that.
    if (
      !object ||
      !node ||
      node.space_id !== object.space_id ||
      !(await this.may(actor, node.space_id, node.node_id, 'view'))
    )
      return { object_uri: uri, state: 'forbidden' }
    return {
      object_uri: uri,
      state: 'ok',
      module: 'drive',
      title: node.name,
      ...(node.kind === 'file'
        ? {
            subtitle: `${formatSize(node.size_bytes)}${node.mime_type ? ` ${node.mime_type}` : ''}`,
          }
        : {}),
      badges: [node.kind],
      security_tier: 'tier1_workspace',
      updated_at: node.updated_at,
    }
  }

  /** Whether the account may do what needs `required` with the node a URI names. */
  async mayWithUri(actor: ActorContext, uri: string, required: PermissionLevel): Promise<boolean> {
    const object = parseObjectUri(withoutRoutingHint(uri))
    if (!object || object.module !== 'drive') return false
    return this.may(actor, object.space_id, object.object_id, required)
  }

  /** The node a URI names, for an account that holds `required` on it. */
  private async owned(
    actor: ActorContext,
    uri: string,
    required: PermissionLevel,
  ): Promise<DriveNodeRecord> {
    const object = parseObjectUri(withoutRoutingHint(uri))
    if (!object || object.module !== 'drive') throw new PlatformError('not_found')
    const node = await this.node(object.space_id, object.object_id)
    await this.need(actor, node.space_id, node.node_id, required)
    return node
  }

  private async handle(accountId: string): Promise<string> {
    const account = await this.ctx.repos.accounts.getAccount(accountId)
    return account ? accountHandle(account) : accountId
  }

  private tell(actor: ActorContext, node: DriveNodeRecord, payload: Record<string, unknown>): void {
    void this.ctx.events
      .emit({
        event_type: PLATFORM_EVENT.DRIVE_UPDATED,
        actor,
        space_id: node.space_id,
        object_uri: nodeUri(node.space_id, node.node_id),
        payload: {
          node_id: node.node_id,
          kind: node.kind,
          name: node.name,
          version: node.version,
          ...payload,
        },
      })
      .catch(() => undefined)
  }
}

const nodeUri = (spaceId: string, nodeId: string): string => objectUri('drive', spaceId, nodeId)
