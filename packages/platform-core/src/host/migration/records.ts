/**
 * The rows of a Space that move with it when it changes host, and the one
 * way each is written in a bundle.
 *
 * A row is written as the kernel writes it to either database: a text, a
 * whole number, a flag, a timestamp, a JSON document as its text, and bytes.
 * PostgreSQL and SQLite keep those differently and read them back
 * differently; here each is read back as the one value both would give, so a
 * bundle written from one is read by the other and means the same.
 *
 * No credential is among these rows. What lets anybody sign in — identities,
 * devices and their keys, refresh tokens, the provider's payloads and its
 * signing keys — stays on the host that issued it. A webhook endpoint's
 * secret is sealed with the source host's key and opens nowhere else, so the
 * endpoints are not carried either, and a bundle says that they are not.
 *
 * Accounts are not rewritten. A row keeps naming the account it named: an
 * account carried to the new host keeps its id there, and one that is
 * another account's duplicate is merged into it, which is what the platform
 * always does with a duplicate (see `auth/accounts.ts`). A member of a Space
 * is likewise named by its account id in `im-proto`'s own record.
 */
import {
  AUDIT_LOGS,
  BLOB_REFS,
  BLOBS,
  COMMENTS,
  DOC_COLLECTIONS,
  DOC_SUGGESTIONS,
  DOC_YJS_UPDATES,
  DOCUMENTS,
  DRIVE_NODE_VERSIONS,
  DRIVE_NODES,
  EXTERNAL_LINKS,
  INBOX_ITEMS,
  OBJECT_GRANTS,
  OBJECT_LINKS,
  PROJECT_CYCLES,
  PROJECTS,
  PROPOSAL_REVIEWERS,
  PROPOSALS,
  SAVED_VIEWS,
  THREADS,
  WORK_ITEMS,
  WORK_RUN_STEPS,
  WORK_RUNS,
  type SqlDatabase,
  type SqlDialect,
  type SqlParam,
  type SqlRow,
  type Table,
} from '../../storage/index.js'
import { cell } from '../../storage/sql.js'

/**
 * How the rows of one Space are told in a table: by a `space_id` of their
 * own, or through a parent row that has one.
 */
export type CarriedScope = 'space' | { readonly parent: Table; readonly on: string }

export interface CarriedTable {
  readonly table: Table
  readonly scope: CarriedScope
  /** The columns a Space's rows are read in, which are the table's key. */
  readonly order: readonly string[]
  /**
   * A column that names another row of the same table. It is written empty
   * first and filled in once every row is there, so that no row is asked to
   * name one that is not there yet.
   */
  readonly within?: string
  /** Written only as the Space is activated: the audit trail is append-only, and what is in it cannot be taken back. */
  readonly atActivation?: true
  /** Whether only a document's latest state is carried, and not the history folded into it. */
  readonly latestState?: true
}

/** The tables that move, in the order they are written: nothing before what it names. */
export const CARRIED: readonly CarriedTable[] = [
  { table: DOC_COLLECTIONS, scope: 'space', order: ['collection_id'] },
  { table: DOCUMENTS, scope: 'space', order: ['doc_id'], within: 'parent_doc_id' },
  {
    table: DOC_YJS_UPDATES,
    scope: { parent: DOCUMENTS, on: 'doc_id' },
    order: ['doc_id', 'seq'],
    latestState: true,
  },
  { table: PROJECTS, scope: 'space', order: ['project_id'] },
  { table: PROJECT_CYCLES, scope: { parent: PROJECTS, on: 'project_id' }, order: ['cycle_id'] },
  { table: PROPOSALS, scope: 'space', order: ['proposal_id'] },
  {
    table: PROPOSAL_REVIEWERS,
    scope: { parent: PROPOSALS, on: 'proposal_id' },
    order: ['proposal_id', 'reviewer_id'],
  },
  { table: DOC_SUGGESTIONS, scope: 'space', order: ['suggestion_id'] },
  { table: WORK_ITEMS, scope: 'space', order: ['item_id'], within: 'parent_item_id' },
  { table: SAVED_VIEWS, scope: 'space', order: ['view_id'] },
  { table: DRIVE_NODES, scope: 'space', order: ['node_id'], within: 'parent_id' },
  {
    table: DRIVE_NODE_VERSIONS,
    scope: { parent: DRIVE_NODES, on: 'node_id' },
    order: ['node_id', 'version'],
  },
  { table: EXTERNAL_LINKS, scope: 'space', order: ['ext_link_id'] },
  { table: OBJECT_GRANTS, scope: 'space', order: ['grant_id'] },
  { table: OBJECT_LINKS, scope: 'space', order: ['link_id'] },
  { table: THREADS, scope: 'space', order: ['thread_id'] },
  { table: COMMENTS, scope: 'space', order: ['comment_id'] },
  { table: INBOX_ITEMS, scope: 'space', order: ['inbox_id'] },
  { table: WORK_RUNS, scope: 'space', order: ['run_id'] },
  { table: WORK_RUN_STEPS, scope: { parent: WORK_RUNS, on: 'run_id' }, order: ['step_id'] },
  { table: BLOBS, scope: 'space', order: ['sha256'] },
  { table: BLOB_REFS, scope: 'space', order: ['sha256', 'object_uri'] },
  // Last, and only as the Space is activated.
  { table: AUDIT_LOGS, scope: 'space', order: ['audit_id'], atActivation: true },
]

/**
 * What stays behind, and why, as a bundle says of itself. A webhook endpoint
 * is registered again on the new host, which gives it a secret of its own.
 */
export const NOT_CARRIED = [
  { table: 'webhook_endpoints', reason: 'secret_sealed' },
  { table: 'webhook_deliveries', reason: 'ledger_of_the_source_host' },
] as const

/** The carried table of that name. */
export const carriedByName = (name: string): CarriedTable | undefined =>
  CARRIED.find(({ table }) => table.name === name)

/** A row as a bundle carries it: one value per column, as both databases would give it. */
export type CarriedRow = Record<string, string | number | null | { readonly $bytes: string }>

/** The number of rows read from a table at a time. */
export const ROW_PAGE = 500

const stable = (value: unknown): unknown =>
  Array.isArray(value)
    ? value.map(stable)
    : value !== null && typeof value === 'object'
      ? Object.fromEntries(
          Object.keys(value)
            .sort()
            .map((key) => [key, stable((value as Record<string, unknown>)[key])]),
        )
      : value

/** A value as JSON with its keys in one order, so that two writings of it compare equal. */
export const stableText = (value: unknown): string => JSON.stringify(stable(value)) as string

/**
 * Whether a column holds a JSON document. PostgreSQL keeps these as `jsonb`
 * and reads them back parsed, where SQLite keeps the text they were written
 * as — so they are the columns whose two readings have to be told apart. The
 * platform names every one of them `…_json`, and types a few `json` besides.
 * (A test reads the columns PostgreSQL really has, so that a table added
 * against this is caught.)
 */
export const holdsDocument = (column: { name: string; type: string }): boolean =>
  column.type === 'json' || column.name.endsWith('_json')

/** A row of either database as the one row a bundle carries. */
export function carriedRow(table: Table, row: SqlRow): CarriedRow {
  const out: CarriedRow = {}
  for (const column of table.columns) {
    const { name, type } = column
    const value = row[name]
    if (holdsDocument(column)) {
      out[name] =
        value === null || value === undefined
          ? null
          : JSON.stringify(stable(cell.json<unknown>(value)))
      continue
    }
    switch (type) {
      case 'text':
        out[name] = cell.text(value)
        break
      case 'integer':
        out[name] = cell.int(value)
        break
      case 'boolean':
        out[name] = cell.bool(value) ? 1 : 0
        break
      case 'time':
        out[name] = cell.time(value)
        break
      case 'json':
        out[name] =
          value === null || value === undefined
            ? null
            : JSON.stringify(stable(cell.json<unknown>(value)))
        break
      case 'binary': {
        const bytes = cell.binary(value)
        out[name] = bytes ? { $bytes: Buffer.from(bytes).toString('base64') } : null
        break
      }
    }
  }
  return out
}

/** Why a bundle is not one this host can read. The reason is data, for a client to say in its own words. */
export class BundleFault extends Error {
  constructor(
    readonly reason: string,
    readonly detail: Record<string, unknown> = {},
  ) {
    super(`space migration bundle: ${reason}`)
    this.name = 'BundleFault'
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/

/**
 * A carried row as the parameters of an insert. A row that is not what the
 * table has now — a column missing, a column unknown, a value of another
 * kind — is refused whole: it was written by another version of the platform.
 */
/** A document as a bundle carries it — its text — checked, for the parameter it is written back as. */
function document(value: unknown, where: { table: string; column: string }): SqlParam {
  if (value === null) return null
  if (typeof value !== 'string') throw new BundleFault('not_a_text', where)
  // A document is carried as text, and only a document is written back as one.
  try {
    JSON.parse(value)
  } catch {
    throw new BundleFault('not_a_document', where)
  }
  return value
}

export function paramsOf(table: Table, carried: unknown): SqlParam[] {
  if (!isRecord(carried)) throw new BundleFault('not_a_row', { table: table.name })
  // A document written before the schema version column existed was written in schema 1.
  const row: Record<string, unknown> =
    table.name === DOCUMENTS.name && !Object.hasOwn(carried, 'schema_version')
      ? { ...carried, schema_version: 1 }
      : carried
  if (Object.keys(row).length !== table.columns.length)
    throw new BundleFault('not_this_schema', { table: table.name })
  const out: SqlParam[] = []
  for (const column of table.columns) {
    const { name, type } = column
    if (!Object.hasOwn(row, name))
      throw new BundleFault('not_this_schema', { table: table.name })
    const value = row[name]
    const where = { table: table.name, column: name }
    if (holdsDocument(column)) {
      out.push(document(value, where))
      continue
    }
    switch (type) {
      case 'text':
        if (value !== null && typeof value !== 'string') throw new BundleFault('not_a_text', where)
        out.push(value)
        break
      case 'json':
        out.push(document(value, where))
        break
      case 'integer':
        if (typeof value !== 'number' || !Number.isSafeInteger(value))
          throw new BundleFault('not_a_number', where)
        out.push(value)
        break
      case 'boolean':
        if (value !== 0 && value !== 1) throw new BundleFault('not_a_flag', where)
        out.push(value)
        break
      case 'time':
        if (value !== null && (typeof value !== 'string' || !TIME.test(value)))
          throw new BundleFault('not_a_time', where)
        out.push(value)
        break
      case 'binary': {
        if (value === null) {
          out.push(null)
          break
        }
        // Written back only as it was written: the one spelling of these bytes, and no other.
        if (!isRecord(value) || Object.keys(value).length !== 1)
          throw new BundleFault('not_bytes', where)
        const spelled = value['$bytes']
        if (
          typeof spelled !== 'string' ||
          spelled.length % 4 !== 0 ||
          Buffer.from(spelled, 'base64').toString('base64') !== spelled
        )
          throw new BundleFault('not_bytes', where)
        out.push(new Uint8Array(Buffer.from(spelled, 'base64')))
        break
      }
    }
  }
  return out
}

/** A boolean as a literal of the database: PostgreSQL has no `1` for it. */
const flagOf = (dialect: SqlDialect): string => (dialect === 'postgres' ? 'TRUE' : '1')

const quoted = (table: Table, name: string): string => `${table.name}."${name}"`

/** The rows of a Space one table has, before they are paged. */
function sourceOf(
  db: Pick<SqlDatabase, 'dialect'>,
  carried: CarriedTable,
  spaceId: string,
): { sql: string; params: SqlParam[] } {
  const { table, scope } = carried
  const columns = table.columns.map(({ name }) => quoted(table, name)).join(', ')
  if (scope === 'space') {
    return { sql: `SELECT ${columns} FROM ${table.name} WHERE "space_id" = ?`, params: [spaceId] }
  }
  const parent = scope.parent
  let sql =
    `SELECT ${columns} FROM ${table.name} JOIN ${parent.name} ON ${quoted(table, scope.on)} = ${quoted(parent, scope.on)}` +
    ` WHERE ${quoted(parent, 'space_id')} = ?`
  if (carried.latestState) {
    // The latest full state and what came after it, up to the version that is kept. The history folded into it stays behind.
    sql +=
      ` AND ${quoted(table, 'seq')} <= ${quoted(parent, 'version')}` +
      ` AND ${quoted(table, 'seq')} >= COALESCE((SELECT MAX(s."seq") FROM ${table.name} s` +
      ` WHERE s."${scope.on}" = ${quoted(table, scope.on)} AND s."is_snapshot" = ${flagOf(db.dialect)}), 0)`
  }
  return { sql, params: [spaceId] }
}

/** The table's rows of a Space, a page at a time, in the order the table is read in. */
export function pageOf(
  db: Pick<SqlDatabase, 'dialect'>,
  carried: CarriedTable,
  spaceId: string,
  offset: number,
  limit = ROW_PAGE,
): { sql: string; params: SqlParam[] } {
  const source = sourceOf(db, carried, spaceId)
  const by = carried.order.map((name) => quoted(carried.table, name)).join(', ')
  return {
    sql: `${source.sql} ORDER BY ${by} LIMIT ? OFFSET ?`,
    params: [...source.params, limit, offset],
  }
}

/** How many rows of a table a Space has, counted the way they are read. */
export function countOf(
  db: Pick<SqlDatabase, 'dialect'>,
  carried: CarriedTable,
  spaceId: string,
): { sql: string; params: SqlParam[] } {
  const source = sourceOf(db, carried, spaceId)
  return { sql: `SELECT COUNT(*) AS n FROM (${source.sql}) AS counted`, params: source.params }
}

/** The columns of each table that name one account. */
export const ACCOUNT_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  doc_collections: ['created_by'],
  documents: ['created_by', 'updated_by'],
  doc_suggestions: ['author_id', 'decided_by'],
  projects: ['created_by'],
  work_items: ['reporter_id'],
  saved_views: ['created_by'],
  drive_nodes: ['created_by', 'updated_by'],
  drive_node_versions: ['uploaded_by'],
  object_grants: ['created_by'],
  object_links: ['created_by'],
  threads: ['resolved_by', 'created_by'],
  comments: ['author_id'],
  inbox_items: ['recipient_id', 'actor_id'],
  proposals: ['proposer_id', 'decided_by'],
  proposal_reviewers: ['reviewer_id'],
  work_runs: ['actor_id'],
  work_run_steps: ['actor_id'],
  audit_logs: ['actor_id'],
}

/** The columns of each table that hold accounts as a JSON list. */
export const ACCOUNT_LISTS: Readonly<Record<string, readonly string[]>> = {
  work_items: ['assignee_ids_json'],
  proposals: ['reviewer_ids_json'],
}

/**
 * Every account the rows of a Space name in one table, as far as its
 * columns say. A column may hold something else — a Tag, a link's token —
 * and whatever is not an account is left for the caller to tell.
 */
export async function accountsIn(
  db: SqlDatabase,
  carried: CarriedTable,
  spaceId: string,
): Promise<string[]> {
  const source = sourceOf(db, carried, spaceId)
  const found = new Set<string>()
  const read = async (column: string, only?: string) => {
    const sql =
      `SELECT DISTINCT "${column}" AS id FROM (${source.sql}) AS rows_of_space` +
      ` WHERE "${column}" IS NOT NULL${only ? ` AND "principal_type" = ?` : ''}`
    for (const row of await db.all(sql, only ? [...source.params, only] : source.params)) {
      const id = cell.text(row.id)
      if (id) found.add(id)
    }
  }
  for (const column of ACCOUNT_COLUMNS[carried.table.name] ?? []) await read(column)
  // A grant's principal is an account only when it says so; the rest of the time it is a Tag or a link's token.
  if (carried.table.name === 'object_grants') await read('principal_id', 'account')
  for (const column of ACCOUNT_LISTS[carried.table.name] ?? []) {
    for (const row of await db.all(
      `SELECT DISTINCT "${column}" AS said FROM (${source.sql}) AS rows_of_space WHERE "${column}" IS NOT NULL`,
      source.params,
    )) {
      const said = cell.text(row.said)
      if (!said) continue
      let list: unknown
      try {
        list = JSON.parse(said)
      } catch {
        continue
      }
      if (Array.isArray(list)) for (const id of list) if (typeof id === 'string') found.add(id)
    }
  }
  return [...found]
}

/** A column that names a row of another table. */
export interface RowReference {
  readonly column: string
  readonly table: string
  readonly on: string
}

/**
 * The columns of each table that name a row of another table. A row of a
 * bundle may name only a row of the Space the bundle is: one that named a
 * row of another Space would put this Space's content — or its authority —
 * on that one's object. (A column that names a row of its own table is the
 * table's `within`, checked once every row is there.)
 */
export const ROW_REFERENCES: Readonly<Record<string, readonly RowReference[]>> = {
  documents: [{ column: 'collection_id', table: 'doc_collections', on: 'collection_id' }],
  doc_suggestions: [
    { column: 'doc_id', table: 'documents', on: 'doc_id' },
    { column: 'proposal_id', table: 'proposals', on: 'proposal_id' },
  ],
  work_items: [
    { column: 'project_id', table: 'projects', on: 'project_id' },
    { column: 'cycle_id', table: 'project_cycles', on: 'cycle_id' },
    { column: 'description_doc_id', table: 'documents', on: 'doc_id' },
  ],
  saved_views: [{ column: 'project_id', table: 'projects', on: 'project_id' }],
  comments: [{ column: 'thread_id', table: 'threads', on: 'thread_id' }],
  audit_logs: [{ column: 'proposal_id', table: 'proposals', on: 'proposal_id' }],
}

/**
 * The columns of each table that hold an address in the platform, which must
 * be an address in the Space. A grant, or a back-reference, that named
 * another Space's object would be read as this Space's word about that one.
 * (What an audit row says it was about is history, and is shown as such.)
 */
export const URI_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  proposals: ['primary_uri'],
  doc_suggestions: ['linked_uri'],
  external_links: ['object_uri'],
  object_grants: ['object_uri'],
  object_links: ['source_uri', 'target_uri'],
  threads: ['object_uri'],
  inbox_items: ['object_uri'],
  work_runs: ['target_uri'],
  blob_refs: ['object_uri'],
}

/** Every account a carried row names, as far as the table's columns say. */
export function accountsNamed(table: Table, carried: Record<string, unknown>): string[] {
  const out: string[] = []
  const add = (value: unknown): void => {
    if (typeof value === 'string' && value) out.push(value)
  }
  for (const column of ACCOUNT_COLUMNS[table.name] ?? []) add(carried[column])
  // A grant's principal is an account only when it says so.
  if (table.name === 'object_grants' && carried['principal_type'] === 'account')
    add(carried['principal_id'])
  for (const column of ACCOUNT_LISTS[table.name] ?? []) {
    const said = carried[column]
    if (typeof said !== 'string') continue
    let list: unknown
    try {
      list = JSON.parse(said)
    } catch {
      continue
    }
    if (Array.isArray(list)) for (const id of list) add(id)
  }
  return out
}

/**
 * Removes every carried row of a Space, in the opposite of the order they
 * are written. The audit trail is not among them: it is written when a Space
 * is activated and never taken back.
 */
export async function forgetRows(db: SqlDatabase, spaceId: string): Promise<void> {
  for (const { table, scope, atActivation } of [...CARRIED].reverse()) {
    if (atActivation) continue
    if (scope === 'space') await db.run(`DELETE FROM ${table.name} WHERE "space_id" = ?`, [spaceId])
    else
      await db.run(
        `DELETE FROM ${table.name} WHERE "${scope.on}" IN (SELECT "${scope.on}" FROM ${scope.parent.name} WHERE "space_id" = ?)`,
        [spaceId],
      )
  }
}
