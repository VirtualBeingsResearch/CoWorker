/**
 * Documents in the platform's tables: the collections they sit in, the
 * documents themselves, the CRDT updates that are their history, and the
 * light index of the revision suggestions in them.
 *
 * A document's text lives in its CRDT updates and nowhere else: what the
 * `documents` row keeps is its version (the number of its latest update),
 * a plain-text copy to read by, and the tokens to search it by. A revision
 * suggestion's text lives in the CRDT document as marks; the row about it
 * is only what a list or an inbox needs to know.
 */
import { PlatformError } from '../errors.js'
import type { PermissionLevel, TagMatchMode } from '../permission/model.js'
import { Queries, readers as r } from './queries.js'
import type { SqlParam } from './sql.js'
import type { SearchSource } from './search.js'
import type { SqlDatabase } from './sql.js'
import { column as c, table, type Row } from './table.js'

/** What a member of the container is allowed to do without a Tag of their own. Approving is granted per Tag. */
export type ContainerPermission = Exclude<PermissionLevel, 'approve' | 'admin'>

export const DOC_KINDS = ['page', 'work_item_body', 'template'] as const
export type DocKind = (typeof DOC_KINDS)[number]

export const DOC_SUGGESTION_STATUSES = ['open', 'accepted', 'rejected'] as const
export type DocSuggestionStatus = (typeof DOC_SUGGESTION_STATUSES)[number]

export interface DocCollection {
  collection_id: string
  space_id: string
  name: string
  icon: string | null
  /** The `im-proto` Tag ids whose members see the collection. Empty: every member. */
  access_tags: string[]
  tag_match_mode: TagMatchMode
  default_member_permission: ContainerPermission
  tag_permissions: Record<string, PermissionLevel>
  sort_order: number
  created_by: string
  created_at: string
}

export interface DocumentRecord {
  doc_id: string
  space_id: string
  collection_id: string | null
  parent_doc_id: string | null
  kind: DocKind
  title: string
  /** Equal to the `seq` of the latest update kept for the document. */
  version: number
  /** The highest document schema the text is written with. It only goes up. */
  schema_version: number
  plain_text_cache: string
  search_tokens: string
  sort_order: number
  created_by: string
  updated_by: string
  archived_at: string | null
  created_at: string
  updated_at: string
}

/** One CRDT update of a document's history. */
export interface DocUpdateRow {
  doc_id: string
  seq: number
  /** The update carries the whole state up to here, so reading can start from it. */
  is_snapshot: boolean
  /** A snapshot kept for good, so that a change can be diffed against it. */
  is_milestone: boolean
  payload: Uint8Array
  created_at: string
}

/** The index row of a revision suggestion. The suggestion itself is in the CRDT document. */
export interface DocSuggestion {
  suggestion_id: string
  doc_id: string
  space_id: string
  author_id: string
  linked_uri: string | null
  proposal_id: string | null
  summary: string
  status: DocSuggestionStatus
  decided_by: string | null
  decided_at: string | null
  created_at: string
}

export const DOC_COLLECTIONS = table(
  'doc_collections',
  [
    c.text('collection_id'),
    c.text('space_id'),
    c.text('name'),
    c.text('icon'),
    c.text('access_tags_json'),
    c.text('tag_match_mode'),
    c.text('default_member_permission'),
    c.text('tag_permissions_json'),
    c.integer('sort_order'),
    c.text('created_by'),
    c.time('created_at'),
  ],
  ['collection_id'],
)

export const DOCUMENTS = table(
  'documents',
  [
    c.text('doc_id'),
    c.text('space_id'),
    c.text('collection_id'),
    c.text('parent_doc_id'),
    c.text('kind'),
    c.text('title'),
    c.integer('version'),
    c.integer('schema_version'),
    c.text('plain_text_cache'),
    c.text('search_tokens'),
    c.integer('sort_order'),
    c.text('created_by'),
    c.text('updated_by'),
    c.time('archived_at'),
    c.time('created_at'),
    c.time('updated_at'),
  ],
  ['doc_id'],
)

export const DOC_YJS_UPDATES = table(
  'doc_yjs_updates',
  [
    c.text('doc_id'),
    c.integer('seq'),
    c.boolean('is_snapshot'),
    c.boolean('is_milestone'),
    c.binary('payload'),
    c.time('created_at'),
  ],
  ['doc_id', 'seq'],
)

export const DOC_SUGGESTIONS = table(
  'doc_suggestions',
  [
    c.text('suggestion_id'),
    c.text('doc_id'),
    c.text('space_id'),
    c.text('author_id'),
    c.text('linked_uri'),
    c.text('proposal_id'),
    c.text('summary'),
    c.text('status'),
    c.text('decided_by'),
    c.time('decided_at'),
    c.time('created_at'),
  ],
  ['suggestion_id'],
)

/** Where a search finds the documents: by their canonical URI, and an archived one never. */
export const DOCUMENT_SEARCH: SearchSource = {
  module: 'doc',
  table: DOCUMENTS.name,
  uri: `'obj:doc:' || "space_id" || ':' || "doc_id"`,
  title: '"title"',
  updated_at: '"updated_at"',
  space: '"space_id"',
  archived_at: '"archived_at"',
}

const containerOf = <
  T extends { access_tags: string[]; tag_permissions: Record<string, PermissionLevel> },
>(
  value: Omit<T, 'access_tags' | 'tag_permissions'>,
  row: Record<string, unknown>,
): T =>
  ({
    ...value,
    access_tags: r.strings(row.access_tags_json),
    tag_permissions: r.json(row.tag_permissions_json),
  }) as T

const collectionRow = (collection: DocCollection): Row => ({
  collection_id: collection.collection_id,
  space_id: collection.space_id,
  name: collection.name,
  icon: collection.icon,
  access_tags_json: JSON.stringify(collection.access_tags),
  tag_match_mode: collection.tag_match_mode,
  default_member_permission: collection.default_member_permission,
  tag_permissions_json: JSON.stringify(collection.tag_permissions),
  sort_order: collection.sort_order,
  created_by: collection.created_by,
  created_at: collection.created_at,
})
const collectionOf = (row: Record<string, unknown>): DocCollection =>
  containerOf<DocCollection>(
    {
      collection_id: r.required(row.collection_id)!,
      space_id: r.required(row.space_id)!,
      name: r.required(row.name)!,
      icon: r.text(row.icon),
      tag_match_mode: r.required(row.tag_match_mode) as TagMatchMode,
      default_member_permission: r.required(row.default_member_permission) as ContainerPermission,
      sort_order: r.int(row.sort_order),
      created_by: r.required(row.created_by)!,
      created_at: r.time(row.created_at)!,
    },
    row,
  )

const documentRow = (doc: DocumentRecord): Row => ({
  doc_id: doc.doc_id,
  space_id: doc.space_id,
  collection_id: doc.collection_id,
  parent_doc_id: doc.parent_doc_id,
  kind: doc.kind,
  title: doc.title,
  version: doc.version,
  schema_version: doc.schema_version,
  plain_text_cache: doc.plain_text_cache,
  search_tokens: doc.search_tokens,
  sort_order: doc.sort_order,
  created_by: doc.created_by,
  updated_by: doc.updated_by,
  archived_at: doc.archived_at,
  created_at: doc.created_at,
  updated_at: doc.updated_at,
})
const documentOf = (row: Record<string, unknown>): DocumentRecord => ({
  doc_id: r.required(row.doc_id)!,
  space_id: r.required(row.space_id)!,
  collection_id: r.text(row.collection_id),
  parent_doc_id: r.text(row.parent_doc_id),
  kind: r.required(row.kind) as DocKind,
  title: r.required(row.title)!,
  version: r.int(row.version),
  schema_version: r.int(row.schema_version),
  plain_text_cache: r.required(row.plain_text_cache)!,
  search_tokens: r.required(row.search_tokens)!,
  sort_order: r.int(row.sort_order),
  created_by: r.required(row.created_by)!,
  updated_by: r.required(row.updated_by)!,
  archived_at: r.time(row.archived_at),
  created_at: r.time(row.created_at)!,
  updated_at: r.time(row.updated_at)!,
})

const updateRow = (update: DocUpdateRow): Row => ({
  doc_id: update.doc_id,
  seq: update.seq,
  is_snapshot: update.is_snapshot ? 1 : 0,
  is_milestone: update.is_milestone ? 1 : 0,
  payload: update.payload,
  created_at: update.created_at,
})
const updateOf = (row: Record<string, unknown>): DocUpdateRow => ({
  doc_id: r.required(row.doc_id)!,
  seq: r.int(row.seq),
  is_snapshot: r.bool(row.is_snapshot),
  is_milestone: r.bool(row.is_milestone),
  payload: r.binary(row.payload)!,
  created_at: r.time(row.created_at)!,
})

const suggestionRow = (suggestion: DocSuggestion): Row => ({
  suggestion_id: suggestion.suggestion_id,
  doc_id: suggestion.doc_id,
  space_id: suggestion.space_id,
  author_id: suggestion.author_id,
  linked_uri: suggestion.linked_uri,
  proposal_id: suggestion.proposal_id,
  summary: suggestion.summary,
  status: suggestion.status,
  decided_by: suggestion.decided_by,
  decided_at: suggestion.decided_at,
  created_at: suggestion.created_at,
})
const suggestionOf = (row: Record<string, unknown>): DocSuggestion => ({
  suggestion_id: r.required(row.suggestion_id)!,
  doc_id: r.required(row.doc_id)!,
  space_id: r.required(row.space_id)!,
  author_id: r.required(row.author_id)!,
  linked_uri: r.text(row.linked_uri),
  proposal_id: r.text(row.proposal_id),
  summary: r.required(row.summary)!,
  status: r.required(row.status) as DocSuggestionStatus,
  decided_by: r.text(row.decided_by),
  decided_at: r.time(row.decided_at),
  created_at: r.time(row.created_at)!,
})

/** What a persisted update changed about a document. */
export interface DocumentState {
  version: number
  /** The document schema the text now needs; left out when the write does not change it. */
  schema_version?: number
  plain_text_cache: string
  search_tokens: string
  updated_by: string
  updated_at: string
}

export class SqlDocStore {
  private readonly q: Queries
  constructor(private readonly db: SqlDatabase) {
    this.q = new Queries(db)
  }

  // ---- Collections -------------------------------------------------------

  async putCollection(collection: DocCollection): Promise<void> {
    await this.q.write(DOC_COLLECTIONS.upsert(collectionRow(collection)))
  }

  getCollection(collectionId: string): Promise<DocCollection | undefined> {
    return this.q.one(DOC_COLLECTIONS.selectByKey({ collection_id: collectionId }), collectionOf)
  }

  listCollections(spaceId: string): Promise<DocCollection[]> {
    return this.q.many(
      DOC_COLLECTIONS.select(
        { space_id: spaceId },
        { order: '"sort_order", "created_at", "collection_id"' },
      ),
      collectionOf,
    )
  }

  // ---- Documents ---------------------------------------------------------

  async putDocument(doc: DocumentRecord): Promise<void> {
    await this.q.write(DOCUMENTS.upsert(documentRow(doc)))
  }

  getDocument(docId: string): Promise<DocumentRecord | undefined> {
    return this.q.one(DOCUMENTS.selectByKey({ doc_id: docId }), documentOf)
  }

  /**
   * The documents of a collection, or those of no collection when
   * `collectionId` is `null`. Only those of the kinds named, when any are.
   */
  async listDocuments(
    spaceId: string,
    collectionId: string | null,
    kinds?: readonly DocKind[],
  ): Promise<DocumentRecord[]> {
    const statement = DOCUMENTS.select({ space_id: spaceId, collection_id: collectionId })
    let sql = statement.sql
    const params: SqlParam[] = [...statement.params]
    if (kinds?.length) {
      sql += ` AND "kind" IN (${kinds.map(() => '?').join(', ')})`
      params.push(...kinds)
    }
    sql += ` ORDER BY "sort_order", "created_at", "doc_id"`
    return this.q.rows(sql, params, documentOf)
  }

  /**
   * Removes a document with its history and the index of its suggestions.
   * Resolves whether there was one. What referred to it is not touched: the
   * module that kept it has removed that first.
   */
  async deleteDocument(docId: string): Promise<boolean> {
    return this.db.transaction(async () => {
      await this.q.write(DOC_SUGGESTIONS.delete({ doc_id: docId }))
      await this.q.write(DOC_YJS_UPDATES.delete({ doc_id: docId }))
      return (await this.q.write(DOCUMENTS.deleteByKey({ doc_id: docId }))) > 0
    })
  }

  /** Forgets a Tag of the Space in every collection that names it. Resolves how many did. */
  async forgetTag(spaceId: string, tagId: string): Promise<number> {
    let changed = 0
    for (const collection of await this.listCollections(spaceId)) {
      const access_tags = collection.access_tags.filter((tag) => tag !== tagId)
      const tag_permissions = { ...collection.tag_permissions }
      delete tag_permissions[tagId]
      if (
        access_tags.length === collection.access_tags.length &&
        !(tagId in collection.tag_permissions)
      )
        continue
      await this.putCollection({ ...collection, access_tags, tag_permissions })
      changed += 1
    }
    return changed
  }

  /**
   * Records what the update that made the document `state.version` changed.
   * It only takes when the document still is at `expectedVersion`: an update
   * persisted in the meantime is a conflict, never an overwritten version.
   */
  async setDocumentState(
    docId: string,
    expectedVersion: number,
    state: DocumentState,
  ): Promise<boolean> {
    return (
      (await this.q.write(
        DOCUMENTS.update(
          {
            version: state.version,
            ...(state.schema_version === undefined
              ? {}
              : { schema_version: state.schema_version }),
            plain_text_cache: state.plain_text_cache,
            search_tokens: state.search_tokens,
            updated_by: state.updated_by,
            updated_at: state.updated_at,
          },
          { doc_id: docId, version: expectedVersion },
        ),
      )) > 0
    )
  }

  /** Sets a document's title and who last changed it, whatever its version. The search tokens are rebuilt with it when given. */
  async setDocumentTitle(
    docId: string,
    title: string,
    updatedBy: string,
    updatedAt: string,
    searchTokens?: string,
  ): Promise<boolean> {
    return (
      (await this.q.write(
        DOCUMENTS.update(
          {
            title,
            updated_by: updatedBy,
            updated_at: updatedAt,
            ...(searchTokens === undefined ? {} : { search_tokens: searchTokens }),
          },
          { doc_id: docId },
        ),
      )) > 0
    )
  }

  // ---- The history of updates -------------------------------------------

  /** Appends an update at its `seq`. A second update at a `seq` is the conflict it is. */
  async appendUpdate(update: DocUpdateRow): Promise<void> {
    const statement = DOC_YJS_UPDATES.insertOrIgnoreOn(updateRow(update), ['doc_id', 'seq'])
    if ((await this.q.write(statement)) === 0) throw new PlatformError('block_or_version_conflict')
  }

  async latestUpdate(docId: string): Promise<DocUpdateRow | undefined> {
    return this.q.row(
      `SELECT ${DOC_YJS_UPDATES.list()} FROM ${DOC_YJS_UPDATES.name} WHERE "doc_id" = ? ORDER BY "seq" DESC LIMIT 1`,
      [docId],
      updateOf,
    )
  }

  /** Every update after `afterSeq`, oldest first. */
  updatesAfter(docId: string, afterSeq: number): Promise<DocUpdateRow[]> {
    return this.q.rows(
      `SELECT ${DOC_YJS_UPDATES.list()} FROM ${DOC_YJS_UPDATES.name} WHERE "doc_id" = ? AND "seq" > ? ORDER BY "seq"`,
      [docId, afterSeq],
      updateOf,
    )
  }

  async countUpdates(docId: string): Promise<number> {
    const row = await this.db.get(
      `SELECT CAST(COUNT(*) AS INTEGER) AS n FROM ${DOC_YJS_UPDATES.name} WHERE "doc_id" = ?`,
      [docId],
    )
    return r.int(row?.n)
  }

  /**
   * The updates that make the document what it was at `version`: the
   * snapshot to start from and every update after it. `undefined` when the
   * history that far back has been compacted away, which is also when one of
   * the updates between the snapshot and `version` is missing: a snapshot
   * from before is not the document at `version`.
   */
  async stateAt(docId: string, version: number): Promise<DocUpdateRow[] | undefined> {
    const start = await this.q.row(
      `SELECT ${DOC_YJS_UPDATES.list()} FROM ${DOC_YJS_UPDATES.name}
       WHERE "doc_id" = ? AND "seq" <= ? AND "is_snapshot" = ? ORDER BY "seq" DESC LIMIT 1`,
      [docId, version, 1],
      updateOf,
    )
    if (!start) return undefined
    const rest = await this.q.rows(
      `SELECT ${DOC_YJS_UPDATES.list()} FROM ${DOC_YJS_UPDATES.name}
       WHERE "doc_id" = ? AND "seq" > ? AND "seq" <= ? ORDER BY "seq"`,
      [docId, start.seq, version],
      updateOf,
    )
    // Every update from the snapshot up to the version has to be there, in step.
    const whole =
      rest.length === version - start.seq &&
      rest.every((update, at) => update.seq === start.seq + at + 1)
    return whole ? [start, ...rest] : undefined
  }

  /**
   * Folds the updates from `fromSeq` up to `toSeq` into one: the last of
   * them becomes a snapshot of the whole state, and the others go, except
   * the milestones that are kept for good.
   */
  async compact(
    docId: string,
    fromSeq: number,
    toSeq: number,
    fullState: Uint8Array,
  ): Promise<number> {
    return this.db.transaction(async () => {
      const folded = await this.q.write(
        DOC_YJS_UPDATES.update(
          { payload: fullState, is_snapshot: 1 },
          { doc_id: docId, seq: toSeq },
        ),
      )
      if (folded === 0) throw new PlatformError('not_found')
      return this.q.run(
        `DELETE FROM ${DOC_YJS_UPDATES.name} WHERE "doc_id" = ? AND "seq" >= ? AND "seq" < ? AND "is_milestone" = ?`,
        [docId, fromSeq, toSeq, 0],
      )
    })
  }

  // ---- Revision suggestions ---------------------------------------------

  async putSuggestion(suggestion: DocSuggestion): Promise<void> {
    await this.q.write(DOC_SUGGESTIONS.upsert(suggestionRow(suggestion)))
  }

  getSuggestion(suggestionId: string): Promise<DocSuggestion | undefined> {
    return this.q.one(DOC_SUGGESTIONS.selectByKey({ suggestion_id: suggestionId }), suggestionOf)
  }

  listSuggestions(docId: string, status?: DocSuggestionStatus): Promise<DocSuggestion[]> {
    return this.q.many(
      DOC_SUGGESTIONS.select(
        { doc_id: docId, ...(status ? { status } : {}) },
        { order: '"created_at", "suggestion_id"' },
      ),
      suggestionOf,
    )
  }

  /** Decides a suggestion that is still open. Resolves `false` when it no longer is. */
  async decideSuggestion(
    suggestionId: string,
    decision: Exclude<DocSuggestionStatus, 'open'>,
    by: string,
    at: string,
  ): Promise<boolean> {
    return (
      (await this.q.write(
        DOC_SUGGESTIONS.update(
          { status: decision, decided_by: by, decided_at: at },
          { suggestion_id: suggestionId, status: 'open' },
        ),
      )) > 0
    )
  }
}
