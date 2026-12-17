/**
 * Documents as the server keeps them.
 *
 * A document is its CRDT history in the database and, while anyone has it
 * open, a copy of it in memory that may be a little ahead: what editors
 * wrote since the last update was kept. The copy in memory is the one every
 * change is made on. What an editor writes is kept a moment later, all of it
 * together. What the server itself changes — a suggestion decided, blocks
 * patched — is kept at once, and in this order, always: kept first, and only
 * then put in front of whoever has the document open (Persist-Before-
 * Broadcast). A connection told of an update the database has no record of
 * could be left holding text nobody else will ever see.
 *
 * The order holds across a crash too. A change that was kept and not yet
 * shown is in the database, and is what the next connection is given.
 */
import { accountHandle, actorOf, type ActorContext } from '../account.js'
import { PLATFORM_EVENT } from '../events.js'
import { isPlatformError, PlatformError } from '../errors.js'
import { ACCOUNT_ID_PATTERN, newDocumentId, newSuggestionId } from '../ids.js'
import type {
  CanonicalProjection,
  PlatformModuleContext,
  ProjectionOptions,
} from '../kernel/modules.js'
import {
  effectivePermissions,
  evaluatePermission,
  type EvaluationInput,
} from '../permission/evaluator.js'
import type { PermissionContainer, PermissionLevel } from '../permission/model.js'
import {
  DOC_KINDS,
  type DocKind,
  type DocSuggestion,
  type DocSuggestionStatus,
  type DocumentRecord,
} from '../storage/documents.js'
import type { Proposal, ThreadAnchor } from '../storage/kernel.js'
import { searchTokens } from '../tokenizer.js'
import { objectUri, spaceUri } from '../uri.js'
import * as Y from 'yjs'
import { anchorOf, findPassage, type FoundPassage, type Passage } from './anchors.js'
import { AS_IT_STANDS, blocksFromMarkdown } from './blocks.js'
import { KeyedMutex } from './mutex.js'
import { projectDocument, type ProjectionBody } from './projection.js'
import {
  createPlatformDocSchema,
  requiredSchemaVersion,
  seedYDocFromProseMirror,
} from './schema.js'
import {
  backfillBlockIds,
  changeDocument,
  documentText,
  patchBlocks,
  readDocument,
  suggestionChange,
  suggestionsIn,
  type BlockOp,
  type Editor,
  type MadeChange,
  type PatchMode,
  type SuggestionDecision,
} from './transform.js'

const TITLE_MAX = 200
const MARKDOWN_MAX = 1 << 20
const OPS_MAX = 200
const OP_MARKDOWN_MAX = 256 * 1024
const SUMMARY_MAX = 200
const PLAIN_TEXT_MAX = 20_000

/** What the server's own changes to a document are marked with, so that they are never taken for an editor's. */
export const SERVER_ORIGIN = 'platform:doc'

/** What an account may do with a document over a live connection. */
export type DocAccess = 'none' | 'read' | 'suggest' | 'edit'

/** A document the server has open. */
export interface Frame {
  readonly docId: string
  readonly yDoc: Y.Doc
  /** The version kept: the `seq` of the latest update in the database. */
  version: number
  /** The state the database has, as a Yjs state vector. What is in memory and not in it is not kept yet. */
  persisted: Uint8Array
  /** The `seq` of the snapshot the kept history starts from. */
  snapshotSeq: number
  /** Who wrote what is not kept yet, the last of them last. */
  writers: ActorContext[]
  /** How many updates have come in over all. Says whether what is in memory moved while a keep was writing. */
  changes: number
  /** Whether anything in memory is not kept yet. */
  dirty: boolean
  /**
   * Uncommitted transactional snapshot of `yDoc` while a multi-action proposal
   * holds this document's turn. Cleared as soon as the turn exits so rolled-back
   * changes never touch the live `yDoc`.
   */
  staged?: Y.Doc
  usedAt: number
  timer?: NodeJS.Timeout
}

/** What the live server is told, so that what it shows is what is kept. */
export interface DocLive {
  /** Told of a change the server made, once it is kept, to show it to whoever has the document open. */
  onKept?: (docId: string, update: Uint8Array, version: number) => void
  /** Told when the server let go of a document, to close whatever still shows the copy it had. */
  onDropped?: (docId: string) => void
  /** Told that what the accounts of a Space may do with its documents changed, to look again at every connection. */
  onAccessChanged?: (spaceId: string) => void
  /** Told that a document now needs a newer schema, so that older connections can be let go. */
  onSchemaUpgraded?: (docId: string, schemaVersion: number) => void
}

export interface DocServiceOptions {
  /** How long what an editor wrote is left in memory before it is kept. */
  debounceMs?: number
  /** Once this many updates have piled up on a snapshot, the history is folded into one. */
  compactAfter?: number
  /** How long a document that nobody has open and nobody is reading stays in memory. */
  idleMs?: number
  onError?: (error: unknown, docId: string) => void
}

export interface CreateDocInput {
  space_id: string
  collection_id?: string | null
  parent_doc_id?: string | null
  kind?: DocKind
  title: string
  markdown?: string
}

/** A document another module keeps. It is in no collection and under no document. */
export interface OwnedDocInput {
  space_id: string
  kind: DocKind
  title: string
  markdown?: string
}

export interface PatchInput {
  ops: readonly BlockOp[]
  /** `direct` unless asked otherwise. */
  mode?: PatchMode
  /** The version the caller read. A document that moved on since is not patched. */
  expected_version?: number
  /** The object a suggestion is about, such as the work item it closes. */
  linked_uri?: string | null
}

export interface PatchResult {
  doc_id: string
  version: number
  block_ids: string[]
  /** The one suggestion a patch offered as a suggestion is. */
  suggestion_id: string | null
}

export interface DecideInput {
  expected_version?: number
  /** The proposal whose approval this decides is, when it is one. Its own entry says what was done. */
  proposal?: Proposal
}

export interface DecisionResult {
  doc_id: string
  suggestion_id: string
  decision: Exclude<DocSuggestionStatus, 'open'>
  version: number
}

interface CommitPlan {
  milestone: boolean
  /** Written in the same transaction as the update. */
  alongside?: (at: string) => Promise<void>
  /** The event told of once the update is kept. */
  told?: { event_type: string; payload: (version: number) => Record<string, unknown> }
}

type RecordOf = Pick<
  DocumentRecord,
  'space_id' | 'doc_id' | 'collection_id' | 'parent_doc_id' | 'archived_at' | 'kind'
>

/**
 * Where a document that is in no collection hangs. It is the module that
 * keeps such a document — the `work` module, for the body of a work item —
 * that knows, and it answers for the kind of document it keeps.
 */
export interface DocumentHome {
  /** The rule the document is seen by: the project's, for the body of one of its items. */
  container: PermissionContainer
  /**
   * The objects of the Space the document is part of, so that a grant on one
   * of them reaches the document.
   */
  within: readonly string[]
}

/** Says where the documents of one kind hang. Resolves `null` for one that is not any more, or was never, kept. */
export type DocumentHomeResolver = (record: RecordOf) => Promise<DocumentHome | null | undefined>

const sameBytes = (left: Uint8Array, right: Uint8Array): boolean =>
  Buffer.from(left).equals(Buffer.from(right))

const docUri = (record: Pick<DocumentRecord, 'space_id' | 'doc_id'>): string =>
  objectUri('doc', record.space_id, record.doc_id)

export class DocService {
  private readonly frames = new Map<string, Frame>()
  private readonly locks = new KeyedMutex()
  /** The documents a live server is showing, which must stay in memory. */
  private readonly shown = new Set<string>()
  /** Where the documents of each kind that another module keeps hang, by kind. */
  private readonly homes = new Map<DocKind, DocumentHomeResolver>()
  private readonly sweeper: NodeJS.Timeout
  private readonly settings: Required<
    Pick<DocServiceOptions, 'debounceMs' | 'compactAfter' | 'idleMs'>
  > &
    DocServiceOptions
  /** The live server, when there is one. */
  live: DocLive | null = null

  constructor(
    private readonly ctx: PlatformModuleContext,
    options: DocServiceOptions = {},
  ) {
    this.settings = { debounceMs: 1000, compactAfter: 64, idleMs: 10 * 60_000, ...options }
    this.sweeper = setInterval(() => void this.sweep(), 60_000)
    this.sweeper.unref()
  }

  private report(error: unknown, docId: string): void {
    this.settings.onError?.(error, docId)
  }

  // ---- What an account may do --------------------------------------------

  /** The question the permission model answers about a document, or `null` when the document is nobody's to see. */
  private async question(
    actor: ActorContext,
    record: RecordOf,
    required: PermissionLevel,
  ): Promise<EvaluationInput | null> {
    const space = await this.ctx.spaces.space(record.space_id)
    // A Space this host does not have is not a Space whose documents are here.
    if (!space) throw new PlatformError('not_found')
    // A document another module keeps — the body of a work item — hangs by
    // that module's own container, and is asked for there.
    if (!record.collection_id) {
      const home = this.homes.get(record.kind)
      if (home) {
        const found = await home(record)
        // Kept by a module, and that module has nothing for it. Nobody's to see.
        if (!found) return null
        return {
          actor,
          space,
          container: found.container,
          object_chain: [docUri(record), ...found.within],
          grants: await this.ctx.repos.grants.list(record.space_id),
          required,
        }
      }
    }
    const collection = !record.collection_id
      ? undefined
      : await this.ctx.repos.docs.getCollection(record.collection_id)
    const own = collection && collection.space_id === record.space_id ? collection : undefined
    // A collection's rule is the container's. Without a collection the rule is
    // the Space's own: every member may edit.
    const container: PermissionContainer = {
      uri: spaceUri(record.space_id),
      access_tags: own?.access_tags ?? [],
      tag_match_mode: own?.tag_match_mode ?? 'any',
      default_member_permission: own?.default_member_permission ?? 'edit',
      tag_permissions: own?.tag_permissions ?? {},
    }
    // The document, the one it is in, and so on up to the one at the top.
    const object_chain: string[] = []
    const seen = new Set<string>()
    let child: RecordOf | undefined = record
    while (child) {
      const current: RecordOf = child
      if (seen.has(current.doc_id)) break
      seen.add(current.doc_id)
      object_chain.push(docUri(current))
      const parent: DocumentRecord | undefined = current.parent_doc_id
        ? await this.ctx.repos.docs.getDocument(current.parent_doc_id)
        : undefined
      child = parent && parent.space_id === record.space_id ? parent : undefined
    }
    return {
      actor,
      space,
      container,
      object_chain,
      grants: await this.ctx.repos.grants.list(record.space_id),
      required,
    }
  }

  /** Whether the account may do what needs `required` with the document. */
  async may(actor: ActorContext, record: RecordOf, required: PermissionLevel): Promise<boolean> {
    const input = await this.question(actor, record, required)
    if (!input) return false
    // An archived document is a record: it is read, and only whoever administers the Space changes it.
    if (record.archived_at)
      return required === 'view'
        ? evaluatePermission(input)
        : effectivePermissions(input).has('admin')
    return evaluatePermission(input)
  }

  /** What an account may do with a document over a live connection. */
  async accessOf(actor: ActorContext, record: RecordOf): Promise<DocAccess> {
    // Asked of `view` first: it is what every connection needs, and a Space that has moved, or is not
    // here yet, refuses even that (see `effectivePermissions`).
    if (!(await this.may(actor, record, 'view'))) return 'none'
    // A Space that is moving out is read here by everyone, until the move is given up or is over.
    if ((await this.ctx.spaces.space(record.space_id))?.moving?.state === 'leaving') return 'read'
    if (await this.may(actor, record, 'edit')) return 'edit'
    if (await this.may(actor, record, 'suggest')) return 'suggest'
    return 'read'
  }

  private async require(docId: string): Promise<DocumentRecord> {
    const record = await this.ctx.repos.docs.getDocument(docId)
    if (!record) throw new PlatformError('not_found')
    return record
  }

  /** Whoever may edit the document; gives back the record it is kept in. */
  async requireEdit(actor: ActorContext, docId: string): Promise<DocumentRecord> {
    const record = await this.require(docId)
    await this.need(actor, record, 'edit')
    return record
  }

  private async need(
    actor: ActorContext,
    record: RecordOf,
    required: PermissionLevel,
  ): Promise<void> {
    if (!(await this.may(actor, record, required)))
      throw new PlatformError('permission_denied', { details: { action: required } })
  }

  /** The document a canonical URI names, when it is that document and it is there. */
  async recordOf(uri: string, spaceId: string, docId: string): Promise<DocumentRecord> {
    const record = await this.require(docId)
    if (record.space_id !== spaceId || docUri(record) !== uri) throw new PlatformError('not_found')
    return record
  }

  // ---- Documents ---------------------------------------------------------

  /** Makes a document. Whoever may edit where it goes may make one there. */
  async create(actor: ActorContext, input: CreateDocInput): Promise<DocumentRecord> {
    // The body of a work item is made with the item, by the module that keeps it.
    if (input.kind === 'work_item_body') throw PlatformError.invalid('kind', 'kept_by_a_module')
    const { record, markdown, parent } = await this.read(actor, input)
    await this.need(actor, record, 'edit')
    if (parent) await this.need(actor, parent, 'edit')
    return this.insert(actor, record, markdown, true)
  }

  /**
   * Makes a document that another module keeps, such as the body of a work
   * item. The caller is in its own transaction and has already decided that
   * the account may: nothing is asked of the document, because what it is
   * allowed to be is what the thing that keeps it is. Nothing is told of the
   * document on its own either. What happens to it is told as part of what
   * happens to the thing that keeps it.
   */
  async createOwned(actor: ActorContext, input: OwnedDocInput): Promise<DocumentRecord> {
    const { record, markdown } = await this.read(actor, {
      ...input,
      collection_id: null,
      parent_doc_id: null,
    })
    return this.insert(actor, record, markdown, false)
  }

  /** Says where the documents of a kind hang, when another module keeps them. */
  home(kind: DocKind, resolver: DocumentHomeResolver): void {
    this.homes.set(kind, resolver)
  }

  /** Removes a document another module kept, with its history and its suggestions, as what kept it is removed. */
  removeOwned(docId: string): Promise<boolean> {
    return this.ctx.repos.docs.deleteDocument(docId)
  }

  /**
   * The documents of a collection, or of none, as the library's tree lists
   * them: the pages, for an account that may see each. The body of a work
   * item is a document and is not in the tree.
   */
  async listForTree(
    actor: ActorContext,
    spaceId: string,
    collectionId: string | null,
  ): Promise<DocumentRecord[]> {
    const documents = await this.ctx.repos.docs.listDocuments(spaceId, collectionId, [
      'page',
      'template',
    ])
    const seen = await Promise.all(
      documents.map((record) => this.may(actor, record, 'view').catch(() => false)),
    )
    return documents.filter((_, at) => seen[at])
  }

  /** Reads what a caller sent as a document to make. It is data: every field is read and checked. */
  private async read(
    actor: ActorContext,
    input: CreateDocInput,
  ): Promise<{
    record: DocumentRecord
    markdown: string
    parent: DocumentRecord | undefined
  }> {
    const title = input.title.trim()
    if (!title) throw PlatformError.invalid('title', 'empty')
    if (title.length > TITLE_MAX) throw PlatformError.invalid('title', 'too_long')
    if (input.kind !== undefined && !DOC_KINDS.includes(input.kind))
      throw PlatformError.invalid('kind', 'unknown_value')
    const markdown = input.markdown ?? ''
    if (Buffer.byteLength(markdown, 'utf8') > MARKDOWN_MAX)
      throw new PlatformError('payload_too_large')
    if (!(await this.ctx.spaces.space(input.space_id))) throw new PlatformError('not_found')
    const collection = input.collection_id
      ? await this.ctx.repos.docs.getCollection(input.collection_id)
      : undefined
    const parent = input.parent_doc_id
      ? await this.ctx.repos.docs.getDocument(input.parent_doc_id)
      : undefined
    // A collection or a parent that is not there is refused like any other
    // object the account may not use: whether it is there is not said.
    const nowhere =
      (input.collection_id !== undefined && input.collection_id !== null && !collection) ||
      (input.parent_doc_id !== undefined &&
        input.parent_doc_id !== null &&
        (!parent || parent.space_id !== input.space_id))
    if (nowhere) throw new PlatformError('permission_denied', { details: { action: 'edit' } })

    const at = this.ctx.now().toISOString()
    return {
      record: {
        doc_id: newDocumentId(),
        space_id: input.space_id,
        collection_id: collection?.collection_id ?? null,
        parent_doc_id: parent?.doc_id ?? null,
        kind: input.kind ?? 'page',
        title,
        version: 1,
        schema_version: 1,
        plain_text_cache: '',
        search_tokens: '',
        sort_order: 0,
        created_by: actor.account_id,
        updated_by: actor.account_id,
        archived_at: null,
        created_at: at,
        updated_at: at,
      },
      markdown,
      parent: parent && parent.space_id === input.space_id ? parent : undefined,
    }
  }

  /** Writes the document, its first state and the entry that says it was made. */
  private async insert(
    actor: ActorContext,
    record: DocumentRecord,
    markdown: string,
    announce: boolean,
  ): Promise<DocumentRecord> {
    const schema = createPlatformDocSchema()
    const blocks = blocksFromMarkdown(markdown, schema)
    // A document always has a block.
    const yDoc = seedYDocFromProseMirror(
      schema.node('doc', null, blocks.length ? blocks : [schema.nodes.paragraph!.create()]),
    )
    const doc = readDocument(yDoc, schema).doc
    const text = documentText(doc)
    record.schema_version = Math.max(record.schema_version, requiredSchemaVersion(doc))
    record.plain_text_cache = text.slice(0, PLAIN_TEXT_MAX)
    record.search_tokens = searchTokens(`${record.title}\n${text}`)
    await this.ctx.after.run(async (schedule) => {
      await this.ctx.repos.docs.putDocument(record)
      await this.ctx.repos.docs.appendUpdate({
        doc_id: record.doc_id,
        seq: 1,
        is_snapshot: true,
        // The first state is kept for good: every later one can be diffed against it.
        is_milestone: true,
        payload: Y.encodeStateAsUpdate(yDoc),
        created_at: record.created_at,
      })
      await this.ctx.audit.record({
        actor,
        space_id: record.space_id,
        action: 'doc.create',
        target_uri: docUri(record),
        after: JSON.stringify({ doc_id: record.doc_id, kind: record.kind }),
      })
      if (announce)
        schedule(() =>
          this.tell(actor, record, PLATFORM_EVENT.DOC_UPDATED, {
            doc_id: record.doc_id,
            version: 1,
            created: true,
          }),
        )
    })
    return record
  }

  get(docId: string): Promise<DocumentRecord | undefined> {
    return this.ctx.repos.docs.getDocument(docId)
  }

  /** Archives a document, or takes it out of the archive. Whoever administers the Space may. */
  async archive(actor: ActorContext, docId: string, archived: boolean): Promise<DocumentRecord> {
    const before = await this.require(docId)
    await this.need(actor, before, 'admin')
    if (!!before.archived_at === archived) return before
    const at = this.ctx.now().toISOString()
    const record: DocumentRecord = { ...before, archived_at: archived ? at : null, updated_at: at }
    const spaceId = record.space_id
    await this.ctx.after.run(async (schedule) => {
      await this.ctx.repos.docs.putDocument(record)
      await this.ctx.audit.record({
        actor,
        space_id: record.space_id,
        action: archived ? 'doc.archive' : 'doc.unarchive',
        target_uri: docUri(record),
        before: JSON.stringify({ archived_at: before.archived_at }),
        after: JSON.stringify({ archived_at: record.archived_at }),
      })
      schedule(() => {
        // An archived document is read-only for everyone but an admin, and whoever has it open is told so by being cut off.
        this.live?.onAccessChanged?.(spaceId)
        this.tell(actor, record, PLATFORM_EVENT.DOC_UPDATED, { doc_id: docId, archived })
      })
    })
    return record
  }

  /**
   * Renames a document. The version is the history's and is left alone; the
   * title and the search tokens built from the title and the latest whole text
   * are kept together, in the document's own turn, so a change an editor has
   * not yet had kept is still in what the title is searchable with.
   */
  async rename(actor: ActorContext, docId: string, title: string): Promise<DocumentRecord> {
    const before = await this.require(docId)
    if (before.kind !== 'page' && before.kind !== 'template')
      throw PlatformError.invalid('kind', 'kept_by_a_module')
    await this.need(actor, before, 'edit')
    const trimmed = title.trim()
    if (!trimmed) throw PlatformError.invalid('title', 'empty')
    if (trimmed.length > TITLE_MAX) throw PlatformError.invalid('title', 'too_long')
    return this.oneAtATime(docId, async (frame) => {
      const current = await this.require(docId)
      if (current.kind !== 'page' && current.kind !== 'template')
        throw PlatformError.invalid('kind', 'kept_by_a_module')
      if (!(await this.may(actor, current, 'edit')))
        throw new PlatformError('permission_denied', { details: { action: 'edit' } })
      if (current.title === trimmed) return current
      // The whole text in memory, never the cached prefix: what an editor has
      // written a moment ago is part of what a search for the title finds.
      const text = documentText(readDocument(frame.yDoc).doc, AS_IT_STANDS)
      const at = this.ctx.now().toISOString()
      const record: DocumentRecord = {
        ...current,
        title: trimmed,
        updated_by: actor.account_id,
        updated_at: at,
      }
      await this.ctx.after.run(async (schedule) => {
        const written = await this.ctx.repos.docs.setDocumentTitle(
          current.doc_id,
          trimmed,
          actor.account_id,
          at,
          searchTokens(`${trimmed}\n${text}`),
        )
        if (!written) throw new PlatformError('not_found')
        await this.ctx.audit.record({
          actor,
          space_id: current.space_id,
          action: 'doc.rename',
          target_uri: docUri(current),
          before: JSON.stringify({ title: current.title }),
          after: JSON.stringify({ title: trimmed }),
        })
        schedule(() =>
          this.tell(actor, record, PLATFORM_EVENT.DOC_UPDATED, {
            doc_id: current.doc_id,
            title: trimmed,
          }),
        )
      })
      return record
    })
  }

  // ---- What the server changes -------------------------------------------

  private checkVersion(record: DocumentRecord, expected: number | undefined): void {
    if (expected === undefined || expected === record.version) return
    throw new PlatformError('block_or_version_conflict', {
      details: { expected_version: expected, version: record.version },
    })
  }

  /** Writes what an update changed about a document, only where the document is still at `record.version`. */
  private async writeState(
    record: DocumentRecord,
    version: number,
    text: string,
    updatedBy: string,
    at: string,
    schemaVersion: number,
  ): Promise<number> {
    const nextSchema = Math.max(record.schema_version, schemaVersion)
    const written = await this.ctx.repos.docs.setDocumentState(record.doc_id, record.version, {
      version,
      schema_version: nextSchema,
      plain_text_cache: text.slice(0, PLAIN_TEXT_MAX),
      search_tokens: searchTokens(`${record.title}\n${text}`),
      updated_by: updatedBy,
      updated_at: at,
    })
    // Someone else kept an update first: another process, or a keep of this
    // document that was thought finished. Never a version written over.
    if (!written)
      throw new PlatformError('block_or_version_conflict', {
        details: { version: record.version },
      })
    return nextSchema
  }

  /**
   * Keeps a change the server made: the update, what it says about the
   * document, and whatever goes with it, in one transaction. Only once that
   * has committed is the change put on the document in memory and shown.
   */
  private async commit(
    actor: ActorContext,
    frame: Frame,
    record: DocumentRecord,
    made: Pick<MadeChange, 'update' | 'doc' | 'vector'>,
    plan: CommitPlan,
  ): Promise<number | null> {
    const update = made.update
    if (!update) return null
    const version = record.version + 1
    const text = documentText(made.doc)
    const required = requiredSchemaVersion(made.doc)
    const at = this.ctx.now().toISOString()
    let schemaVersion = record.schema_version
    await this.ctx.after.run(async (schedule) => {
      await this.ctx.repos.docs.appendUpdate({
        doc_id: record.doc_id,
        seq: version,
        is_snapshot: false,
        is_milestone: plan.milestone,
        payload: update,
        created_at: at,
      })
      schemaVersion = await this.writeState(record, version, text, actor.account_id, at, required)
      await plan.alongside?.(at)
      if (frame.staged) Y.applyUpdate(frame.staged, update, SERVER_ORIGIN)
      schedule(async () => {
        Y.applyUpdate(frame.yDoc, update, SERVER_ORIGIN)
        frame.version = version
        frame.persisted = made.vector
        this.live?.onKept?.(record.doc_id, update, version)
        if (schemaVersion > record.schema_version)
          this.live?.onSchemaUpgraded?.(record.doc_id, schemaVersion)
        if (plan.told) this.tell(actor, record, plan.told.event_type, plan.told.payload(version))
        await this.fold(frame)
      })
    })
    return version
  }

  /**
   * Patches blocks of a document. Directly, by whoever may edit; or as a
   * suggestion, by whoever may suggest, which changes nothing until it is
   * decided. Nothing is written when a block is gone or the document moved
   * on from the version the caller read.
   */
  async patch(actor: ActorContext, docId: string, input: PatchInput): Promise<PatchResult | null> {
    const mode: PatchMode = input.mode ?? 'direct'
    await this.need(actor, await this.require(docId), mode === 'direct' ? 'edit' : 'suggest')
    if (!input.ops.length || input.ops.length > OPS_MAX)
      throw PlatformError.invalid('ops', 'not_between_1_and_200')
    for (const op of input.ops)
      if ('markdown' in op && Buffer.byteLength(op.markdown, 'utf8') > OP_MARKDOWN_MAX)
        throw PlatformError.invalid('ops', 'markdown_too_long')
    return this.withDoc(
      docId,
      async (frame) => {
        const suggestion_id = newSuggestionId()
        const made = await this.settled(frame, () =>
          patchBlocks(frame.yDoc, input.ops, {
            mode,
            authorId: actor.account_id,
            suggestionId: suggestion_id,
            createdAt: this.ctx.now().toISOString(),
            linkedUri: input.linked_uri ?? null,
          }),
        )
        // Read once everything not kept yet is kept: the version is the one this change is written on.
        const record = await this.require(docId)
        this.checkVersion(record, input.expected_version)
        const version = await this.commit(actor, frame, record, made, {
          // A decided suggestion is kept for good, to diff against.
          milestone: mode === 'suggestion',
          alongside: async (writtenAt) => {
            if (mode === 'suggestion')
              await this.indexSuggestions(actor, record, made.doc, writtenAt)
            await this.ctx.audit.record({
              actor,
              space_id: record.space_id,
              action: 'doc.patch_blocks',
              target_uri: docUri(record),
              after: JSON.stringify({
                mode,
                ops: input.ops.length,
                block_ids: made.block_ids,
                suggestion_id: mode === 'suggestion' ? suggestion_id : null,
                version: record.version + 1,
              }),
            })
            // What the words that were written name is linked to the document, and so is the object a suggestion is about.
            const written = input.ops
              .flatMap((op) => ('markdown' in op ? [op.markdown] : []))
              .join('\n')
            if (written)
              await this.ctx.references.index({
                space_id: record.space_id,
                source_uri: docUri(record),
                text: written,
                relation: 'mentions',
                created_by: actor.account_id,
              })
            if (input.linked_uri)
              await this.ctx.references.index({
                space_id: record.space_id,
                source_uri: docUri(record),
                text: input.linked_uri,
                relation: 'implements',
                created_by: actor.account_id,
              })
          },
          told: {
            event_type:
              mode === 'suggestion'
                ? PLATFORM_EVENT.DOC_SUGGESTION_CREATED
                : PLATFORM_EVENT.DOC_UPDATED,
            payload: (kept) => ({
              doc_id: docId,
              version: kept,
              mode,
              block_ids: made.block_ids,
              suggestion_id: mode === 'suggestion' ? suggestion_id : null,
            }),
          },
        })
        if (version === null) return null
        return {
          doc_id: docId,
          version,
          block_ids: made.block_ids,
          suggestion_id: mode === 'suggestion' ? suggestion_id : null,
        }
      },
      true,
    )
  }

  /**
   * Accepts or declines a revision suggestion. Whoever may approve a
   * revision may; the author of a suggestion may take it back. A suggestion
   * is decided once: the row that says it is open is decided in the same
   * transaction as the words in the document.
   */
  decide(
    actor: ActorContext,
    docId: string,
    suggestionId: string,
    decision: SuggestionDecision,
    input: DecideInput = {},
  ): Promise<DecisionResult | null> {
    return this.withDoc(
      docId,
      (frame) => this.decideIn(frame, actor, docId, suggestionId, decision, input),
      true,
    )
  }

  /**
   * Decides a suggestion in a document whose turn the caller holds
   * (`oneAtATime`). The approval of a proposal is carried out here, in the
   * turn taken before the proposal's transaction opened.
   */
  async decideIn(
    frame: Frame,
    actor: ActorContext,
    docId: string,
    suggestionId: string,
    decision: SuggestionDecision,
    input: DecideInput = {},
  ): Promise<DecisionResult | null> {
    if (frame.docId !== docId) throw new TypeError('Not the document whose turn is held')
    return this.guarded(frame, async () => {
      const record = await this.require(docId)
      await this.need(actor, record, 'view')
      const row = await this.ctx.repos.docs.getSuggestion(suggestionId)
      // A suggestion of another document is not this document's to decide.
      if (!row || row.doc_id !== docId) throw new PlatformError('not_found')
      const own = decision === 'rejected' && row.author_id === actor.account_id
      if (!own) await this.need(actor, record, 'approve')
      if (row.status !== 'open')
        throw new PlatformError('block_or_version_conflict', {
          details: { suggestion_id: suggestionId, status: row.status },
        })
      const made = frame.staged
        ? changeDocument(frame.staged, suggestionChange(suggestionId, decision))
        : await this.settled(frame, () =>
            changeDocument(frame.yDoc, suggestionChange(suggestionId, decision)),
          )
      // Its marks are gone from the document: there is nothing left to decide.
      if (!made.update) throw new PlatformError('not_found')
      // Read once everything not kept yet is kept: the version is the one the decision is written on.
      const current = await this.require(docId)
      this.checkVersion(current, input.expected_version)
      const version = await this.commit(actor, frame, current, made, {
        milestone: true,
        alongside: async (at) => {
          const decided = await this.ctx.repos.docs.decideSuggestion(
            suggestionId,
            decision,
            actor.account_id,
            at,
          )
          // Decided by someone else a moment ago. The words in the document are
          // as that decision made them.
          if (!decided)
            throw new PlatformError('block_or_version_conflict', {
              details: { suggestion_id: suggestionId },
            })
          if (input.proposal === undefined)
            await this.ctx.audit.record({
              actor,
              space_id: current.space_id,
              action: decision === 'accepted' ? 'doc.suggestion.accept' : 'doc.suggestion.reject',
              target_uri: docUri(current),
              before: JSON.stringify({ suggestion_id: suggestionId, status: 'open' }),
              after: JSON.stringify({
                suggestion_id: suggestionId,
                status: decision,
                version: current.version + 1,
              }),
            })
          // The author is told what became of the suggestion.
          await this.inbox(
            actor.account_id,
            [row.author_id].filter((id) => id !== actor.account_id),
            PLATFORM_EVENT.DOC_SUGGESTION_DECIDED,
            current,
            `doc.suggestion.decided:${suggestionId}`,
            row.summary,
            { doc_id: docId, suggestion_id: suggestionId, decision },
          )
        },
        told: {
          event_type: PLATFORM_EVENT.DOC_SUGGESTION_DECIDED,
          payload: (kept) => ({
            doc_id: docId,
            suggestion_id: suggestionId,
            decision,
            version: kept,
          }),
        },
      })
      return {
        doc_id: docId,
        suggestion_id: suggestionId,
        decision,
        version: version ?? current.version,
      }
    })
  }

  // ---- What an editor writes ---------------------------------------------

  /** The whole state of a document as the server has it, for a connection to start from. */
  stateOf(docId: string): Promise<Uint8Array> {
    return this.withDoc(docId, (frame) => Promise.resolve(Y.encodeStateAsUpdate(frame.yDoc)))
  }

  /** Says a connection has the document open, which keeps it in memory. */
  show(docId: string): void {
    this.shown.add(docId)
  }

  /** Says the last connection to a document closed. What was written is kept, and the document let go of. */
  async unshow(docId: string): Promise<void> {
    this.shown.delete(docId)
    await this.withDoc(docId, async (frame) => {
      await this.keep(frame)
      if (!this.shown.has(docId)) this.frames.delete(docId)
    })
  }

  /**
   * What an editor wrote. It goes on the document in memory, and from there
   * to whoever else has it open; it is kept a moment later, together with
   * whatever else is written meanwhile.
   */
  changed(docId: string, update: Uint8Array, writer?: ActorContext): void {
    const frame = this.frames.get(docId)
    if (!frame) return
    Y.applyUpdate(frame.yDoc, update, writer ?? SERVER_ORIGIN)
    if (writer && frame.writers[frame.writers.length - 1] !== writer) frame.writers.push(writer)
    frame.changes += 1
    frame.dirty = true
    frame.usedAt = Date.now()
    frame.timer ??= setTimeout(
      () => void this.flush(docId).catch((error: unknown) => this.report(error, docId)),
      this.settings.debounceMs,
    )
    frame.timer.unref?.()
  }

  /**
   * Keeps everything an editor wrote to the documents of a Space, now. It is
   * asked before the Space is read for a move, so that nothing written to it
   * is left out of what moves; a document that cannot be kept refuses.
   */
  async settle(spaceId: string): Promise<void> {
    for (const docId of [...this.frames.keys()]) {
      const found = await this.ctx.repos.docs.getDocument(docId)
      if (found?.space_id !== spaceId) continue
      await this.withDoc(docId, (frame) => this.keep(frame))
    }
  }

  /** Keeps what an editor wrote to a document, now. */
  flush(docId: string): Promise<number | null> {
    return this.withDoc(docId, (frame) => this.keep(frame))
  }

  /** Keeps what was written and lets go of a document, and closes whatever still shows it. */
  evict(docId: string): Promise<void> {
    return this.withDoc(docId, async (frame) => {
      await this.keep(frame)
      this.drop(frame)
    })
  }

  /** Keeps everything not kept yet, and lets go of every document. */
  async close(): Promise<void> {
    clearInterval(this.sweeper)
    for (const docId of [...this.frames.keys()]) {
      await this.withDoc(docId, (frame) => this.keep(frame)).catch((error: unknown) =>
        this.report(error, docId),
      )
      const frame = this.frames.get(docId)
      if (frame) this.drop(frame)
    }
  }

  private drop(frame: Frame): void {
    if (frame.timer) clearTimeout(frame.timer)
    frame.timer = undefined
    if (this.frames.get(frame.docId) === frame) this.frames.delete(frame.docId)
    this.live?.onDropped?.(frame.docId)
  }

  private async open(docId: string): Promise<Frame> {
    const open = this.frames.get(docId)
    if (open) return open
    const record = await this.require(docId)
    const updates = await this.ctx.repos.docs.stateAt(docId, record.version)
    // The kept history does not add up to the kept version. It is not read as something it is not.
    if (!updates) throw new PlatformError('internal_error')
    const yDoc = new Y.Doc()
    for (const update of updates) Y.applyUpdate(yDoc, update.payload)
    const frame: Frame = {
      docId,
      yDoc,
      version: record.version,
      persisted: Y.encodeStateVector(yDoc),
      snapshotSeq: updates[0]!.seq,
      writers: [],
      changes: 0,
      dirty: false,
      usedAt: Date.now(),
    }
    this.frames.set(docId, frame)
    return frame
  }

  /**
   * Gives blocks made before they carried ids — an old horizontal rule — the
   * ids they now need, and keeps the change as a new version. Only a writable
   * frame is migrated: reading the document never writes it.
   */
  private async migrateFrame(frame: Frame): Promise<void> {
    if (!backfillBlockIds(frame.yDoc).update) return
    // What is only in memory has to be kept first: the backfill is written on top of it.
    if (frame.dirty) await this.keep(frame)
    const made = backfillBlockIds(frame.yDoc)
    if (!made.update) return
    const record = await this.require(frame.docId)
    const version = record.version + 1
    const text = documentText(made.doc)
    const at = this.ctx.now().toISOString()
    const required = requiredSchemaVersion(made.doc)
    await this.ctx.after.run(async (schedule) => {
      await this.ctx.repos.docs.appendUpdate({
        doc_id: record.doc_id,
        seq: version,
        is_snapshot: false,
        is_milestone: false,
        payload: made.update!,
        created_at: at,
      })
      const schemaVersion = await this.writeState(
        record,
        version,
        text,
        record.updated_by,
        at,
        required,
      )
      schedule(async () => {
        Y.applyUpdate(frame.yDoc, made.update!, SERVER_ORIGIN)
        frame.version = version
        frame.persisted = made.vector
        this.live?.onKept?.(record.doc_id, made.update!, version)
        if (schemaVersion > record.schema_version)
          this.live?.onSchemaUpgraded?.(record.doc_id, schemaVersion)
        await this.fold(frame)
      })
    })
  }

  /** Works on a document one thing at a time, with the document the server has of it. */
  private withDoc<T>(
    docId: string,
    work: (frame: Frame) => Promise<T>,
    writable = false,
  ): Promise<T> {
    return this.locks.hold(docId, async () => {
      const frame = await this.open(docId)
      frame.usedAt = Date.now()
      try {
        return await this.guarded(frame, async () => {
          if (writable) await this.migrateFrame(frame)
          return work(frame)
        })
      } finally {
        frame.staged = undefined
      }
    })
  }

  /**
   * Flushes any unsaved live edits before an outer proposal transaction opens,
   * and captures a clean transactional snapshot on `frame.staged` so multiple
   * actions targeting this document in one proposal compose cleanly without
   * mutating the live `yDoc` before commit.
   */
  async stageForTransaction(frame: Frame): Promise<void> {
    await this.settled(frame, () => {
      const copy = new Y.Doc()
      Y.applyUpdate(copy, Y.encodeStateAsUpdate(frame.yDoc))
      frame.staged = copy
    })
  }

  /**
   * What is kept is not what the server took it to be when a write comes
   * back as a conflict: the copy in memory is then let go of, and read again
   * from the database by whoever needs it next.
   */
  private async guarded<T>(frame: Frame, work: () => Promise<T>): Promise<T> {
    try {
      return await work()
    } catch (error) {
      if (isPlatformError(error) && error.code === 'block_or_version_conflict') this.drop(frame)
      throw error
    }
  }

  /**
   * Keeps what is not kept yet, in one transaction: the update, what it says
   * about the document, and the index of the suggestions in it.
   */
  private async keep(frame: Frame): Promise<number | null> {
    if (frame.timer) clearTimeout(frame.timer)
    frame.timer = undefined
    if (!frame.dirty) return null
    // Taken together, with nothing between: the update is exactly what the vector says is kept.
    const payload = Y.encodeStateAsUpdate(frame.yDoc, frame.persisted)
    const kept = Y.encodeStateVector(frame.yDoc)
    const taken = frame.changes
    const writers = [...frame.writers]
    const record = await this.require(frame.docId)
    const version = record.version + 1
    const { doc } = readDocument(frame.yDoc)
    const text = documentText(doc)
    const required = requiredSchemaVersion(doc)
    const writer = writers[writers.length - 1] ?? null
    const at = this.ctx.now().toISOString()
    let schemaVersion = record.schema_version
    await this.ctx.after.run(async (schedule) => {
      await this.ctx.repos.docs.appendUpdate({
        doc_id: frame.docId,
        seq: version,
        is_snapshot: false,
        is_milestone: false,
        payload,
        created_at: at,
      })
      schemaVersion = await this.writeState(
        record,
        version,
        text,
        writer?.account_id ?? record.updated_by,
        at,
        required,
      )
      await this.indexSuggestions(writer, record, doc, at)
      if (text)
        await this.ctx.references.index({
          space_id: record.space_id,
          source_uri: docUri(record),
          text,
          relation: 'mentions',
          created_by: writer?.account_id ?? record.updated_by,
        })
      schedule(async () => {
        frame.version = version
        frame.persisted = kept
        // What came in while this was being written is not kept by it.
        if (frame.changes === taken) frame.dirty = false
        frame.writers = frame.writers.filter((one) => !writers.includes(one))
        if (schemaVersion > record.schema_version)
          this.live?.onSchemaUpgraded?.(frame.docId, schemaVersion)
        if (writer)
          this.tell(writer, record, PLATFORM_EVENT.DOC_UPDATED, { doc_id: frame.docId, version })
        await this.fold(frame)
      })
    })
    return version
  }

  /**
   * Keeps everything not kept yet, and only then makes a change, so that it
   * is written on top of what is kept and of nothing else: an editor's update
   * that was still only in memory would be missing from the history under it.
   */
  private async settled<T>(frame: Frame, make: () => T): Promise<T> {
    for (let round = 0; ; round += 1) {
      await this.keep(frame)
      if (sameBytes(Y.encodeStateVector(frame.yDoc), frame.persisted)) return make()
      // An editor writing without a pause. The change is not made, rather than made on a history with a hole in it.
      if (round >= 50) throw new PlatformError('rate_limited')
    }
  }

  /** Folds the updates since the last snapshot into one, once there are enough of them. */
  private async fold(frame: Frame): Promise<void> {
    const toSeq = frame.version
    // Only a document that is exactly what is kept is folded: the snapshot is the state at `toSeq`, and nothing later.
    if (frame.dirty || toSeq - frame.snapshotSeq < this.settings.compactAfter) return
    const fullState = Y.encodeStateAsUpdate(frame.yDoc)
    await this.ctx.repos.docs.compact(frame.docId, frame.snapshotSeq, toSeq, fullState)
    frame.snapshotSeq = toSeq
  }

  private async sweep(): Promise<void> {
    for (const [docId, frame] of this.frames) {
      if (this.shown.has(docId) || frame.dirty || frame.timer) continue
      if (Date.now() - frame.usedAt < this.settings.idleMs) continue
      await this.locks.hold(docId, async () => {
        if (this.frames.get(docId) === frame && !frame.dirty && !this.shown.has(docId))
          this.frames.delete(docId)
      })
    }
  }

  // ---- Revision suggestions ----------------------------------------------

  /**
   * Makes the index of suggestions say what the document says. A suggestion
   * whose marks appeared is written down and whoever may approve is told; one
   * whose marks are gone is closed, since it was withdrawn.
   */
  private async indexSuggestions(
    by: ActorContext | null,
    record: DocumentRecord,
    doc: Editor['doc'],
    at: string,
  ): Promise<void> {
    const inDoc = suggestionsIn(doc)
    const rows = await this.ctx.repos.docs.listSuggestions(record.doc_id)
    const fresh: DocSuggestion[] = []
    for (const [id, found] of inDoc) {
      if (rows.some((row) => row.suggestion_id === id)) continue
      // An id that is another document's suggestion is not this document's to write over.
      if (await this.ctx.repos.docs.getSuggestion(id)) continue
      const row: DocSuggestion = {
        suggestion_id: id,
        doc_id: record.doc_id,
        space_id: record.space_id,
        author_id: found.author_id || record.updated_by,
        linked_uri: found.linked_uri,
        proposal_id: null,
        summary: (found.insert || found.remove).slice(0, SUMMARY_MAX),
        status: 'open',
        decided_by: null,
        decided_at: null,
        created_at: found.created_at ?? at,
      }
      await this.ctx.repos.docs.putSuggestion(row)
      fresh.push(row)
    }
    for (const row of rows)
      if (row.status === 'open' && !inDoc.has(row.suggestion_id))
        await this.ctx.repos.docs.decideSuggestion(
          row.suggestion_id,
          'rejected',
          by?.account_id ?? row.author_id,
          at,
        )
    for (const row of fresh) {
      const approvers = await this.whoMay(record, 'approve', new Set([row.author_id]))
      if (approvers.length)
        await this.inbox(
          row.author_id,
          approvers,
          PLATFORM_EVENT.DOC_SUGGESTION_CREATED,
          record,
          `doc.suggestion.created:${row.suggestion_id}`,
          row.summary,
          {
            doc_id: record.doc_id,
            suggestion_id: row.suggestion_id,
            author_id: row.author_id,
            linked_uri: row.linked_uri,
          },
        )
    }
  }

  /** The accounts of this host, in the Space, that may do what needs `level` with a document. */
  private async whoMay(
    record: RecordOf,
    level: PermissionLevel,
    except: ReadonlySet<string>,
  ): Promise<string[]> {
    const space = await this.ctx.spaces.space(record.space_id)
    if (!space) return []
    const found: string[] = []
    for (const member of space.members) {
      if (!ACCOUNT_ID_PATTERN.test(member.actor) || except.has(member.actor)) continue
      const account = await this.ctx.repos.accounts.getAccount(member.actor)
      if (!account || account.status !== 'active') continue
      if (await this.may(actorOf(account), record, level)) found.push(account.account_id)
    }
    return found
  }

  private async inbox(
    actorId: string | null,
    recipients: readonly string[],
    eventType: string,
    record: DocumentRecord,
    dedupKey: string,
    summary: string,
    payload: Record<string, unknown>,
  ): Promise<void> {
    if (!recipients.length) return
    await this.ctx.inbox.deliver({
      recipient_ids: recipients,
      event_type: eventType,
      space_id: record.space_id,
      source_domain: 'doc',
      object_uri: docUri(record),
      dedup_key: dedupKey,
      title: record.title,
      summary,
      actor_id: actorId,
      payload,
    })
  }

  private tell(
    actor: ActorContext,
    record: Pick<DocumentRecord, 'space_id' | 'doc_id'>,
    eventType: string,
    payload: Record<string, unknown>,
  ): void {
    void this.ctx.events
      .emit({
        event_type: eventType,
        actor,
        space_id: record.space_id,
        object_uri: docUri(record),
        payload,
      })
      .catch((error: unknown) => this.report(error, record.doc_id))
  }

  /** The suggestions of a document, as the index has them. */
  async suggestions(
    actor: ActorContext,
    docId: string,
    status?: DocSuggestionStatus,
  ): Promise<DocSuggestion[]> {
    const record = await this.require(docId)
    await this.need(actor, record, 'view')
    return this.ctx.repos.docs.listSuggestions(docId, status)
  }

  /** The index row of a suggestion, whichever document it is in. */
  suggestionRow(suggestionId: string): Promise<DocSuggestion | undefined> {
    return this.ctx.repos.docs.getSuggestion(suggestionId)
  }

  /**
   * Runs `work` in a document's turn, and gives it the document as the
   * server has it while the turn is held: nothing else is done to the
   * document meanwhile. Asking for the same turn inside `work` is the same
   * turn, and is not waited for again.
   */
  oneAtATime<T>(docId: string, work: (frame: Frame) => Promise<T>): Promise<T> {
    return this.withDoc(docId, work, true)
  }

  // ---- Reading ------------------------------------------------------------

  /** The document as it is kept, read for what it says. Nothing is kept in memory for it. */
  private async readKept(docId: string, version: number): Promise<Editor | null> {
    const updates = await this.ctx.repos.docs.stateAt(docId, version)
    if (!updates) return null
    const yDoc = new Y.Doc()
    for (const update of updates) Y.applyUpdate(yDoc, update.payload)
    return readDocument(yDoc)
  }

  private async nameOf(accountId: string): Promise<string> {
    const account = await this.ctx.repos.accounts.getAccount(accountId)
    return account ? accountHandle(account) : accountId
  }

  /** The document as every collaborator reads it. */
  async project(
    uri: string,
    spaceId: string,
    docId: string,
    options: ProjectionOptions = {},
  ): Promise<CanonicalProjection> {
    const record = await this.recordOf(uri, spaceId, docId)
    const edit = await this.readKept(docId, record.version)
    if (!edit) throw new PlatformError('internal_error')
    const since = options.since_version
    // What the history no longer reaches back to is not diffed: the whole document is given instead.
    const before = since !== undefined ? await this.readKept(docId, since) : null
    const collection = record.collection_id
      ? await this.ctx.repos.docs.getCollection(record.collection_id)
      : undefined
    const names = new Map<string, string>()
    for (const suggestion of suggestionsIn(edit.doc).values())
      names.set(suggestion.author_id, await this.nameOf(suggestion.author_id))
    const body = projectDocument(
      {
        doc: edit.doc,
        before: before?.doc ?? null,
        authorOf: (accountId) => names.get(accountId) ?? accountId,
      },
      options,
    )
    return {
      object_uri: uri,
      module: 'doc',
      version: record.version,
      etag: `v${record.version}:${record.updated_at}`,
      frontmatter: {
        uri,
        title: record.title,
        version: record.version,
        kind: record.kind,
        collection_id: record.collection_id,
        parent_doc_id: record.parent_doc_id,
        access_tags: collection?.access_tags ?? [],
        created_at: record.created_at,
        updated_at: record.updated_at,
        updated_by: await this.nameOf(record.updated_by),
        archived_at: record.archived_at,
        open_suggestions: (await this.ctx.repos.docs.listSuggestions(docId, 'open')).length,
      },
      ...body,
    }
  }

  /**
   * The words of a document as every collaborator reads them, for a module
   * that keeps the document and reads it as part of its own object. The
   * document is read as it is kept, and nothing of it is kept in memory for it.
   */
  async bodyOf(
    docId: string,
    since?: number,
    options: ProjectionOptions = {},
  ): Promise<ProjectionBody | null> {
    const record = await this.require(docId)
    const edit = await this.readKept(docId, record.version)
    if (!edit) return null
    // What the history no longer reaches back to is not diffed: the whole document is given instead.
    const before = since !== undefined ? await this.readKept(docId, since) : null
    const names = new Map<string, string>()
    for (const suggestion of suggestionsIn(edit.doc).values())
      names.set(suggestion.author_id, await this.nameOf(suggestion.author_id))
    return projectDocument(
      {
        doc: edit.doc,
        before: before?.doc ?? null,
        authorOf: (accountId) => names.get(accountId) ?? accountId,
      },
      since === undefined ? options : { ...options, since_version: since },
    )
  }

  anchor(docId: string, passage: Passage): Promise<ThreadAnchor> {
    return this.withDoc(docId, (frame) =>
      Promise.resolve(anchorOf(readDocument(frame.yDoc), passage)),
    )
  }

  /** Where a discussion's anchor is now in a document as it is kept. */
  async passage(docId: string, anchor: ThreadAnchor | null): Promise<FoundPassage | null> {
    const record = await this.require(docId)
    const edit = await this.readKept(docId, record.version)
    return edit ? findPassage(edit, anchor) : null
  }
}
