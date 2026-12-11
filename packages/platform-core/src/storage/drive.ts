/**
 * The drive of a Space, the links from its objects to what is outside, and
 * the endpoints by which the outside reports to a Space.
 *
 * A node of the drive is a folder or a file. A file is its versions: each one
 * is the hash of its content and nothing else, and the bytes behind a hash
 * are kept by the blob store and may be shared by many files. A folder states
 * a rule for what is inside it, the way a collection or a project does.
 *
 * An external link is what an object of the Space has to do with something on
 * another system: a pull request, a commit, a build. It hangs by one object
 * and is the same link however many times it is reported.
 *
 * A webhook endpoint is where another system reports to a Space. Its secret
 * is sealed, and never kept as it was given. Every delivery is written down
 * by its id before it has any effect, so a report that comes twice is
 * carried out once.
 */
import type { PermissionLevel, TagMatchMode } from '../permission/model.js'
import { Queries, byBytes, readers as r } from './queries.js'
import type { SearchSource } from './search.js'
import type { SqlDatabase } from './sql.js'
import { column as c, table, type Row } from './table.js'
import type { ContainerPermission } from './documents.js'

export const DRIVE_KINDS = ['folder', 'file'] as const
export type DriveKind = (typeof DRIVE_KINDS)[number]

export interface DriveNodeRecord {
  /** `drv_<ulid>`. */
  node_id: string
  space_id: string
  /** `null` at the root of the Space's drive. */
  parent_id: string | null
  kind: DriveKind
  name: string
  mime_type: string | null
  /** Of the latest version of a file; `0` for a folder. */
  size_bytes: number
  latest_sha256: string | null
  /** How many versions a file has had. `1` for a folder. */
  version: number
  /** The `im-proto` Tag ids whose members see the folder and what is in it. Empty: every member. */
  access_tags: string[]
  tag_match_mode: TagMatchMode
  default_member_permission: ContainerPermission
  tag_permissions: Record<string, PermissionLevel>
  /** Tokens of the name, to find the node by. */
  search_tokens: string
  created_by: string
  updated_by: string
  created_at: string
  updated_at: string
}

export interface DriveNodeVersion {
  node_id: string
  version: number
  sha256: string
  size_bytes: number
  mime_type: string | null
  uploaded_by: string
  created_at: string
}

export const DRIVE_NODES = table(
  'drive_nodes',
  [
    c.text('node_id'),
    c.text('space_id'),
    c.text('parent_id'),
    c.text('kind'),
    c.text('name'),
    c.text('mime_type'),
    c.integer('size_bytes'),
    c.text('latest_sha256'),
    c.integer('version'),
    c.text('access_tags_json'),
    c.text('tag_match_mode'),
    c.text('default_member_permission'),
    c.text('tag_permissions_json'),
    c.text('search_tokens'),
    c.text('created_by'),
    c.text('updated_by'),
    c.time('created_at'),
    c.time('updated_at'),
  ],
  ['node_id'],
)

export const DRIVE_NODE_VERSIONS = table(
  'drive_node_versions',
  [
    c.text('node_id'),
    c.integer('version'),
    c.text('sha256'),
    c.integer('size_bytes'),
    c.text('mime_type'),
    c.text('uploaded_by'),
    c.time('created_at'),
  ],
  ['node_id', 'version'],
)

/** Where a search finds the files and folders: by their canonical URI. */
export const DRIVE_NODE_SEARCH: SearchSource = {
  module: 'drive',
  table: 'drive_nodes',
  uri: `'obj:drive:' || "space_id" || ':' || "node_id"`,
  title: '"name"',
  updated_at: '"updated_at"',
  space: '"space_id"',
}

export const EXTERNAL_LINK_KINDS = ['pr', 'commit', 'branch', 'ci', 'url'] as const
export type ExternalLinkKind = (typeof EXTERNAL_LINK_KINDS)[number]

/** How the system an external link points to names itself. */
export const EXTERNAL_LINK_PROVIDERS = ['github', 'gitlab', 'gitea', 'forgejo', 'manual'] as const
export type ExternalLinkProvider = (typeof EXTERNAL_LINK_PROVIDERS)[number]

export interface ExternalLinkRecord {
  ext_link_id: string
  space_id: string
  /** The object of the Space the link hangs by. */
  object_uri: string
  provider: ExternalLinkProvider
  kind: ExternalLinkKind
  /** What the other system knows the thing as: a pull request's number, a commit's hash. */
  external_ref: string
  title: string
  url: string
  /** As the other system has it: `open`, `merged`, `closed`, `success`... */
  status: string
  meta: Record<string, unknown>
  created_at: string
  updated_at: string
}

export const EXTERNAL_LINKS = table(
  'external_links',
  [
    c.text('ext_link_id'),
    c.text('space_id'),
    c.text('object_uri'),
    c.text('provider'),
    c.text('kind'),
    c.text('external_ref'),
    c.text('title'),
    c.text('url'),
    c.text('status'),
    c.text('meta_json'),
    c.time('created_at'),
    c.time('updated_at'),
  ],
  ['ext_link_id'],
)

export const WEBHOOK_PROVIDERS = ['github', 'gitlab', 'gitea', 'forgejo'] as const
export type WebhookProvider = (typeof WEBHOOK_PROVIDERS)[number]

export interface WebhookEndpoint {
  endpoint_id: string
  space_id: string
  provider: WebhookProvider
  /** The secret the other system signs with, sealed with the host's sealing key. */
  secret_sealed: string
  created_by: string
  created_at: string
}

export interface WebhookDelivery {
  space_id: string
  provider: WebhookProvider
  /** The id the other system gives this report. The same id coming again is the same report. */
  delivery_id: string
  received_at: string
  /** What was done with it, in a word. */
  result: string
}

export const WEBHOOK_ENDPOINTS = table(
  'webhook_endpoints',
  [
    c.text('endpoint_id'),
    c.text('space_id'),
    c.text('provider'),
    c.text('secret_sealed'),
    c.text('created_by'),
    c.time('created_at'),
  ],
  ['endpoint_id'],
)

export const WEBHOOK_DELIVERIES = table(
  'webhook_deliveries',
  [
    c.text('space_id'),
    c.text('provider'),
    c.text('delivery_id'),
    c.time('received_at'),
    c.text('result'),
  ],
  ['space_id', 'provider', 'delivery_id'],
)

const nodeRow = (node: DriveNodeRecord): Row => ({
  node_id: node.node_id,
  space_id: node.space_id,
  parent_id: node.parent_id,
  kind: node.kind,
  name: node.name,
  mime_type: node.mime_type,
  size_bytes: node.size_bytes,
  latest_sha256: node.latest_sha256,
  version: node.version,
  access_tags_json: JSON.stringify(node.access_tags),
  tag_match_mode: node.tag_match_mode,
  default_member_permission: node.default_member_permission,
  tag_permissions_json: JSON.stringify(node.tag_permissions),
  search_tokens: node.search_tokens,
  created_by: node.created_by,
  updated_by: node.updated_by,
  created_at: node.created_at,
  updated_at: node.updated_at,
})
const nodeOf = (row: Record<string, unknown>): DriveNodeRecord => ({
  node_id: r.required(row.node_id)!,
  space_id: r.required(row.space_id)!,
  parent_id: r.text(row.parent_id),
  kind: r.required(row.kind) as DriveKind,
  name: r.required(row.name)!,
  mime_type: r.text(row.mime_type),
  size_bytes: r.int(row.size_bytes),
  latest_sha256: r.text(row.latest_sha256),
  version: r.int(row.version),
  access_tags: r.strings(row.access_tags_json),
  tag_match_mode: r.required(row.tag_match_mode) as TagMatchMode,
  default_member_permission: r.required(row.default_member_permission) as ContainerPermission,
  tag_permissions: r.json(row.tag_permissions_json),
  search_tokens: r.required(row.search_tokens)!,
  created_by: r.required(row.created_by)!,
  updated_by: r.required(row.updated_by)!,
  created_at: r.time(row.created_at)!,
  updated_at: r.time(row.updated_at)!,
})

const versionRow = (version: DriveNodeVersion): Row => ({ ...version })
const versionOf = (row: Record<string, unknown>): DriveNodeVersion => ({
  node_id: r.required(row.node_id)!,
  version: r.int(row.version),
  sha256: r.required(row.sha256)!,
  size_bytes: r.int(row.size_bytes),
  mime_type: r.text(row.mime_type),
  uploaded_by: r.required(row.uploaded_by)!,
  created_at: r.time(row.created_at)!,
})

const linkRow = (link: ExternalLinkRecord): Row => ({
  ext_link_id: link.ext_link_id,
  space_id: link.space_id,
  object_uri: link.object_uri,
  provider: link.provider,
  kind: link.kind,
  external_ref: link.external_ref,
  title: link.title,
  url: link.url,
  status: link.status,
  meta_json: JSON.stringify(link.meta),
  created_at: link.created_at,
  updated_at: link.updated_at,
})
const linkOf = (row: Record<string, unknown>): ExternalLinkRecord => ({
  ext_link_id: r.required(row.ext_link_id)!,
  space_id: r.required(row.space_id)!,
  object_uri: r.required(row.object_uri)!,
  provider: r.required(row.provider) as ExternalLinkProvider,
  kind: r.required(row.kind) as ExternalLinkKind,
  external_ref: r.required(row.external_ref)!,
  title: r.required(row.title)!,
  url: r.required(row.url)!,
  status: r.required(row.status)!,
  meta: r.json(row.meta_json),
  created_at: r.time(row.created_at)!,
  updated_at: r.time(row.updated_at)!,
})

/** What is directly inside a folder as a person reads it: folders, then files, each by the bytes of their names. */
const inReadingOrder = (nodes: DriveNodeRecord[]): DriveNodeRecord[] =>
  nodes.sort((left, right) => {
    if (left.kind !== right.kind) return left.kind === 'folder' ? -1 : 1
    return byBytes(left.name, right.name) || byBytes(left.node_id, right.node_id)
  })

export interface DriveStore {
  putNode(node: DriveNodeRecord): Promise<void>
  getNode(nodeId: string): Promise<DriveNodeRecord | undefined>
  /** What is directly inside a folder, or in the root of the Space's drive when `parentId` is `null`: folders, then files, each as their names' bytes read. */
  listChildren(spaceId: string, parentId: string | null): Promise<DriveNodeRecord[]>
  /** The node of that name directly inside a folder. */
  childNamed(
    spaceId: string,
    parentId: string | null,
    name: string,
  ): Promise<DriveNodeRecord | undefined>
  /** The folder a node is in, and so on up to the root. */
  ancestors(nodeId: string): Promise<DriveNodeRecord[]>
  /** Every file of a Space, whatever folder it is in. */
  listFiles(spaceId: string): Promise<DriveNodeRecord[]>
  deleteNode(spaceId: string, nodeId: string): Promise<boolean>
  putVersion(version: DriveNodeVersion): Promise<void>
  listVersions(nodeId: string): Promise<DriveNodeVersion[]>
  /** How many bytes the latest versions of the files of a Space take up. */
  usage(spaceId: string): Promise<number>
  /** Forgets a Tag of the Space in every folder that names it. Resolves how many did. */
  forgetTag(spaceId: string, tagId: string): Promise<number>
}

const NAME_ORDER = { order: '"name", "node_id"' }

export class SqlDriveStore implements DriveStore {
  private readonly q: Queries
  constructor(private readonly db: SqlDatabase) {
    this.q = new Queries(db)
  }

  async putNode(node: DriveNodeRecord): Promise<void> {
    await this.q.write(DRIVE_NODES.upsert(nodeRow(node)))
  }

  getNode(nodeId: string): Promise<DriveNodeRecord | undefined> {
    return this.q.one(DRIVE_NODES.selectByKey({ node_id: nodeId }), nodeOf)
  }

  async listChildren(spaceId: string, parentId: string | null): Promise<DriveNodeRecord[]> {
    // A database reads names in the order of its own locale. They are put in the order of their bytes here.
    return inReadingOrder(
      await this.q.many(
        DRIVE_NODES.select({ space_id: spaceId, parent_id: parentId }, NAME_ORDER),
        nodeOf,
      ),
    )
  }

  childNamed(
    spaceId: string,
    parentId: string | null,
    name: string,
  ): Promise<DriveNodeRecord | undefined> {
    return this.q.one(
      DRIVE_NODES.selectByKey({ space_id: spaceId, parent_id: parentId, name }),
      nodeOf,
    )
  }

  async ancestors(nodeId: string): Promise<DriveNodeRecord[]> {
    const chain: DriveNodeRecord[] = []
    const seen = new Set<string>([nodeId])
    let child = await this.getNode(nodeId)
    // A loop is not a folder tree. It is not walked either.
    while (child?.parent_id && !seen.has(child.parent_id)) {
      const parent = await this.getNode(child.parent_id)
      if (!parent) break
      seen.add(parent.node_id)
      chain.push(parent)
      child = parent
    }
    return chain
  }

  async listFiles(spaceId: string): Promise<DriveNodeRecord[]> {
    return inReadingOrder(
      await this.q.many(DRIVE_NODES.select({ space_id: spaceId, kind: 'file' }), nodeOf),
    )
  }

  async deleteNode(spaceId: string, nodeId: string): Promise<boolean> {
    return (await this.q.write(DRIVE_NODES.deleteByKey({ space_id: spaceId, node_id: nodeId }))) > 0
  }

  async putVersion(version: DriveNodeVersion): Promise<void> {
    await this.q.write(DRIVE_NODE_VERSIONS.upsert(versionRow(version)))
  }

  listVersions(nodeId: string): Promise<DriveNodeVersion[]> {
    return this.q.many(
      DRIVE_NODE_VERSIONS.select({ node_id: nodeId }, { order: '"version"' }),
      versionOf,
    )
  }

  async usage(spaceId: string): Promise<number> {
    const row = await this.db.get(
      `SELECT CAST(COALESCE(SUM("size_bytes"), 0) AS INTEGER) AS n FROM ${DRIVE_NODES.name} WHERE "space_id" = ? AND "kind" = 'file'`,
      [spaceId],
    )
    return r.int(row?.n)
  }

  async forgetTag(spaceId: string, tagId: string): Promise<number> {
    let changed = 0
    const nodes = await this.q.rows(
      `SELECT ${DRIVE_NODES.list()} FROM ${DRIVE_NODES.name} WHERE "space_id" = ? AND ("access_tags_json" <> '[]' OR "tag_permissions_json" <> '{}')`,
      [spaceId],
      nodeOf,
    )
    for (const node of nodes) {
      const access_tags = node.access_tags.filter((tag) => tag !== tagId)
      const tag_permissions = { ...node.tag_permissions }
      delete tag_permissions[tagId]
      if (!node.access_tags.includes(tagId) && !(tagId in node.tag_permissions)) continue
      await this.putNode({ ...node, access_tags, tag_permissions })
      changed += 1
    }
    return changed
  }
}

export interface ExternalLinkStore {
  /**
   * Records the link. A link that is already there by its object, provider and
   * reference is brought up to date, and is still the same link.
   */
  put(link: ExternalLinkRecord): Promise<{ created: boolean; ext_link_id: string }>
  get(extLinkId: string): Promise<ExternalLinkRecord | undefined>
  /** The links that hang by an object, oldest first. */
  list(spaceId: string, objectUri: string): Promise<ExternalLinkRecord[]>
  /** Every link of a Space of one kind, on any object, oldest first. */
  listByKind(spaceId: string, kind: ExternalLinkKind): Promise<ExternalLinkRecord[]>
  /** Removes every link that hangs by an object, as the object is removed. */
  deleteForObject(spaceId: string, objectUri: string): Promise<number>
  delete(spaceId: string, extLinkId: string): Promise<boolean>
}

/** What makes a link the same link as one that is already there. */
const LINK_IDENTITY = ['space_id', 'object_uri', 'provider', 'external_ref'] as const

export class SqlExternalLinkStore implements ExternalLinkStore {
  private readonly q: Queries
  constructor(db: SqlDatabase) {
    this.q = new Queries(db)
  }

  async put(link: ExternalLinkRecord): Promise<{ created: boolean; ext_link_id: string }> {
    const identity = Object.fromEntries(LINK_IDENTITY.map((name) => [name, link[name]]))
    const changed = await this.q.write(
      EXTERNAL_LINKS.insertOrIgnoreOn(linkRow(link), LINK_IDENTITY),
    )
    if (changed > 0) return { created: true, ext_link_id: link.ext_link_id }
    await this.q.write(
      EXTERNAL_LINKS.update(
        {
          kind: link.kind,
          title: link.title,
          url: link.url,
          status: link.status,
          meta_json: JSON.stringify(link.meta),
          updated_at: link.updated_at,
        },
        identity,
      ),
    )
    const existing = await this.q.one(EXTERNAL_LINKS.select(identity), linkOf)
    return { created: false, ext_link_id: existing?.ext_link_id ?? link.ext_link_id }
  }

  get(extLinkId: string): Promise<ExternalLinkRecord | undefined> {
    return this.q.one(EXTERNAL_LINKS.selectByKey({ ext_link_id: extLinkId }), linkOf)
  }

  list(spaceId: string, objectUri: string): Promise<ExternalLinkRecord[]> {
    return this.q.many(
      EXTERNAL_LINKS.select(
        { space_id: spaceId, object_uri: objectUri },
        { order: '"created_at", "ext_link_id"' },
      ),
      linkOf,
    )
  }

  listByKind(spaceId: string, kind: ExternalLinkKind): Promise<ExternalLinkRecord[]> {
    return this.q.many(
      EXTERNAL_LINKS.select({ space_id: spaceId, kind }, { order: '"created_at", "ext_link_id"' }),
      linkOf,
    )
  }

  async delete(spaceId: string, extLinkId: string): Promise<boolean> {
    return (
      (await this.q.write(
        EXTERNAL_LINKS.deleteByKey({ space_id: spaceId, ext_link_id: extLinkId }),
      )) > 0
    )
  }

  deleteForObject(spaceId: string, objectUri: string): Promise<number> {
    return this.q.run(
      `DELETE FROM ${EXTERNAL_LINKS.name} WHERE "space_id" = ? AND "object_uri" = ?`,
      [spaceId, objectUri],
    )
  }
}

export interface WebhookStore {
  putEndpoint(endpoint: WebhookEndpoint): Promise<void>
  getEndpoint(spaceId: string, provider: WebhookProvider): Promise<WebhookEndpoint | undefined>
  deleteEndpoint(spaceId: string, provider: WebhookProvider): Promise<boolean>
  /** Writes the delivery down. Resolves `false` when this provider's report with this id was already written down. */
  recordDelivery(delivery: WebhookDelivery): Promise<boolean>
  /** Forgets the deliveries received before `before`. Resolves how many there were. */
  forgetDeliveries(before: string): Promise<number>
}

export class SqlWebhookStore implements WebhookStore {
  private readonly q: Queries
  constructor(db: SqlDatabase) {
    this.q = new Queries(db)
  }

  async putEndpoint(endpoint: WebhookEndpoint): Promise<void> {
    await this.q.write(
      WEBHOOK_ENDPOINTS.upsert({
        endpoint_id: endpoint.endpoint_id,
        space_id: endpoint.space_id,
        provider: endpoint.provider,
        secret_sealed: endpoint.secret_sealed,
        created_by: endpoint.created_by,
        created_at: endpoint.created_at,
      }),
    )
  }

  getEndpoint(spaceId: string, provider: WebhookProvider): Promise<WebhookEndpoint | undefined> {
    return this.q.one(WEBHOOK_ENDPOINTS.selectByKey({ space_id: spaceId, provider }), (row) => ({
      endpoint_id: r.required(row.endpoint_id)!,
      space_id: r.required(row.space_id)!,
      provider: r.required(row.provider) as WebhookProvider,
      secret_sealed: r.required(row.secret_sealed)!,
      created_by: r.required(row.created_by)!,
      created_at: r.time(row.created_at)!,
    }))
  }

  async deleteEndpoint(spaceId: string, provider: WebhookProvider): Promise<boolean> {
    return (await this.q.write(WEBHOOK_ENDPOINTS.deleteByKey({ space_id: spaceId, provider }))) > 0
  }

  async recordDelivery(delivery: WebhookDelivery): Promise<boolean> {
    return (
      (await this.q.write(
        WEBHOOK_DELIVERIES.insertOrIgnore({
          space_id: delivery.space_id,
          provider: delivery.provider,
          delivery_id: delivery.delivery_id,
          received_at: delivery.received_at,
          result: delivery.result,
        }),
      )) > 0
    )
  }

  forgetDeliveries(before: string): Promise<number> {
    return this.q.run(`DELETE FROM ${WEBHOOK_DELIVERIES.name} WHERE "received_at" < ?`, [before])
  }
}
