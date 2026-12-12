/**
 * The `doc` module: documents, the revision suggestions in them, and what
 * hangs on them.
 *
 * A document is an object every collaborator reads the same way — structured
 * frontmatter and Markdown, block by block — whoever they are and whatever
 * asks: a person in an editor, an agent over the API, another module for a
 * card. The module answers for its objects the two questions everyone asks
 * of it: what an account may do with one, and what to call one.
 *
 * Carrying out an approval belongs to the module too. Accepting a suggestion
 * when a proposal is approved is one transaction with everything else the
 * proposal does, and the words change in the document only once that has
 * committed.
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import type { ActorContext } from '../account.js'
import { PlatformError } from '../errors.js'
import type { ActionContext, ActionExecutor, ActionOutcome } from '../kernel/proposals.js'
import type {
  CanonicalProjection,
  ObjectCardSummary,
  PlatformModuleContext,
  ProjectionOptions,
  SpaceModule,
} from '../kernel/modules.js'
import type { PermissionLevel } from '../permission/model.js'
import type { DocumentRecord } from '../storage/documents.js'
import type { ProposalAction } from '../storage/kernel.js'
import { objectUri, parseObjectUri, withoutRoutingHint } from '../uri.js'
import { DocService, type DocServiceOptions, type Frame } from './service.js'
import type { BlockOp, BlockWhere, PatchMode } from './transform.js'

export const ACCEPT_SUGGESTION = 'doc.accept_suggestion'

const BLOCK_ID = /^blk_[0-9A-HJKMNP-TV-Z]{26}$/
const OPS_MAX = 200
const WHERE: readonly BlockWhere[] = ['before', 'after', 'start', 'end']

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** Reads what a caller sent as the blocks to patch. It is data: every field is read and checked. */
export function readBlockOps(value: unknown): BlockOp[] {
  if (!Array.isArray(value) || !value.length || value.length > OPS_MAX)
    throw PlatformError.invalid('ops', 'not_between_1_and_200')
  return value.map((op, at): BlockOp => {
    const field = (name: string): string => `ops.${at}.${name}`
    if (!isRecord(op)) throw PlatformError.invalid(`ops.${at}`, 'not_an_object')
    const block = (): string => {
      const id = op['block_id']
      if (typeof id !== 'string' || !BLOCK_ID.test(id))
        throw PlatformError.invalid(field('block_id'), 'not_a_block_id')
      return id
    }
    const markdown = (): string => {
      const text = op['markdown']
      if (typeof text !== 'string') throw PlatformError.invalid(field('markdown'), 'not_a_string')
      return text
    }
    switch (op['op']) {
      case 'replace':
        return { op: 'replace', block_id: block(), markdown: markdown() }
      case 'insert': {
        const anchor = op['block_id']
        if (anchor !== undefined && (typeof anchor !== 'string' || !BLOCK_ID.test(anchor)))
          throw PlatformError.invalid(field('block_id'), 'not_a_block_id')
        const where = op['where'] ?? (anchor === undefined ? 'end' : 'after')
        if (typeof where !== 'string' || !WHERE.includes(where as BlockWhere))
          throw PlatformError.invalid(field('where'), 'unknown_value')
        return {
          op: 'insert',
          ...(typeof anchor === 'string' ? { block_id: anchor } : {}),
          where: where as BlockWhere,
          markdown: markdown(),
        }
      }
      case 'delete':
        return { op: 'delete', block_id: block() }
      default:
        throw PlatformError.invalid(field('op'), 'unknown_value')
    }
  })
}

/** Reads the mode a patch is asked for. */
export function readPatchMode(value: unknown): PatchMode {
  if (value === undefined || value === 'direct') return 'direct'
  if (value === 'suggestion') return 'suggestion'
  throw PlatformError.invalid('mode', 'unknown_value')
}

export class DocModule implements SpaceModule {
  readonly id = 'doc' as const
  readonly docs: DocService
  /** Carries out the approval of a proposal that accepts a suggestion. */
  readonly acceptSuggestion: ActionExecutor

  constructor(ctx: PlatformModuleContext, options: DocServiceOptions = {}) {
    this.docs = new DocService(ctx, options)
    this.acceptSuggestion = new AcceptSuggestionExecutor(this.docs)
  }

  async projectObject(
    actor: ActorContext,
    uri: string,
    options: ProjectionOptions,
  ): Promise<CanonicalProjection> {
    const found = await this.owned(uri)
    // An account that may not see the document is told nothing about it but that.
    if (!found || !(await this.docs.may(actor, found, 'view'))) throw PlatformError.denied('view')
    const canonical = objectUri('doc', found.space_id, found.doc_id)
    return this.docs.project(canonical, found.space_id, found.doc_id, options)
  }

  async resolveCardSummary(uri: string, actor: ActorContext): Promise<ObjectCardSummary> {
    const found = await this.owned(uri)
    // An account that may not see the document is told nothing about it but that.
    if (!found || !(await this.docs.may(actor, found, 'view')))
      return { object_uri: uri, state: 'forbidden' }
    return {
      object_uri: uri,
      state: 'ok',
      module: 'doc',
      title: found.title,
      subtitle: found.plain_text_cache.slice(0, 120),
      updated_at: found.updated_at,
      badges: [],
      security_tier: 'tier1_workspace',
    }
  }

  async checkAccess(actor: ActorContext, uri: string, action: PermissionLevel): Promise<boolean> {
    const found = await this.owned(uri)
    return found ? this.docs.may(actor, found, action) : false
  }

  async objectTitle(uri: string): Promise<string | null> {
    return (await this.owned(uri))?.title ?? null
  }

  /** The document a URI names, when it is this module's and it is there. */
  private async owned(uri: string): Promise<DocumentRecord | undefined> {
    const object = parseObjectUri(withoutRoutingHint(uri))
    if (!object || object.module !== 'doc') return undefined
    const found = await this.docs.get(object.object_id)
    return found && found.space_id === object.space_id ? found : undefined
  }
}

/**
 * Accepts a revision suggestion, as one action of a proposal.
 *
 * The suggestion is found and said to be open before the proposal is made,
 * and the document it is in is named then: what must not interleave with the
 * approval is known before any lock is taken, and the locks of a decision are
 * taken in one order only.
 */
export class AcceptSuggestionExecutor implements ActionExecutor {
  readonly type = ACCEPT_SUGGESTION
  /** The documents whose turns are held for the approval being carried out, keyed by doc_id. */
  private readonly holding = new AsyncLocalStorage<Map<string, Frame>>()

  constructor(private readonly docs: DocService) {}

  async validate(
    action: ProposalAction,
    context: { actor: ActorContext; space_id: string },
  ): Promise<void> {
    const id = action['suggestion_id']
    if (typeof id !== 'string' || !id) throw PlatformError.invalid('suggestion_id', 'required')
    const row = await this.docs.suggestionRow(id)
    // What a proposal is to accept has to be there to accept when the proposal is made.
    if (!row || row.space_id !== context.space_id)
      throw PlatformError.invalid('suggestion_id', 'unknown')
    const doc = await this.docs.get(row.doc_id)
    if (!doc || !(await this.docs.may(context.actor, doc, 'view')))
      throw PlatformError.invalid('suggestion_id', 'unknown')
    if (!(await this.docs.may(context.actor, doc, 'suggest'))) throw PlatformError.denied('suggest')
    if (row.status !== 'open') throw PlatformError.invalid('suggestion_id', 'not_open')
    const expected = action['expected_version']
    if (expected !== undefined && (!Number.isSafeInteger(expected) || Number(expected) < 1))
      throw PlatformError.invalid('expected_version', 'not_a_version')
    action['doc_id'] = row.doc_id
  }

  lockKey(action: ProposalAction): string | null {
    return `doc:${String(action['doc_id'])}`
  }

  /** The document's turn is taken before the transaction opens and given up after what follows the commit has run. */
  serialise<T>(
    action: ProposalAction,
    _context: ActionContext,
    work: () => Promise<T>,
  ): Promise<T> {
    const docId = String(action['doc_id'])
    return this.docs.oneAtATime(docId, async (frame) => {
      await this.docs.stageForTransaction(frame)
      const held = new Map(this.holding.getStore())
      held.set(docId, frame)
      return this.holding.run(held, work)
    })
  }

  async run(action: ProposalAction, context: ActionContext): Promise<ActionOutcome> {
    const doc_id = String(action['doc_id'])
    const suggestion_id = String(action['suggestion_id'])
    const frame = this.holding.getStore()?.get(doc_id)
    // Decided in the turn already held. Asking for it again would wait for it to be given up.
    if (!frame || frame.docId !== doc_id)
      throw new TypeError('A suggestion is accepted in the turn of the document it is in')
    const expected = action['expected_version']
    const result = await this.docs.decideIn(
      frame,
      context.actor,
      doc_id,
      suggestion_id,
      'accepted',
      typeof expected === 'number'
        ? { expected_version: expected, proposal: context.proposal }
        : { proposal: context.proposal },
    )
    return {
      affected_uris: [objectUri('doc', context.space_id, doc_id)],
      summary: JSON.stringify({
        doc_id,
        suggestion_id,
        decision: 'accepted',
        version: result?.version,
      }),
    }
  }
}
