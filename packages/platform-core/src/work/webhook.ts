/**
 * Webhooks: what other systems tell a Space, and what the Space makes of it.
 *
 * A Space registers an endpoint for a system — a forge — and is given a
 * secret and a path. Everything the system posts to that path is read as that
 * Space's once it is shown to be the system's own report: signed with the
 * secret, or, from a system that signs nothing, saying the secret itself.
 *
 * What is taken from a report is small and fixed. A merge request that names
 * work items is linked to them, and to every other object of the Space it
 * names, and what happened to it is a step of the work on those items. A
 * pipeline is linked to the merge requests of its commit, and how it went is
 * a step too. Nothing in a report is followed, fetched or run: an address in
 * it is kept as an address, and never opened here.
 *
 * A report is read once. The system's own number of the delivery is written
 * down in the same transaction as what the report changed, so a report is
 * either read whole or not at all. One that comes again — because the first
 * was answered late, or not at all — is told so, and changes nothing.
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { actorOf, type ActorContext } from '../account.js'
import { openSecret, sealSecret } from '../auth/keyRing.js'
import { PlatformError } from '../errors.js'
import type { ScheduleEffect } from '../kernel/afterCommit.js'
import { mentionedObjectUris, mentionedWorkKeys } from '../kernel/graph.js'
import type { WorkRunService } from '../kernel/runs.js'
import { newEndpointId } from '../ids.js'
import type { PlatformModuleContext } from '../kernel/modules.js'
import {
  WEBHOOK_PROVIDERS,
  type ExternalLinkRecord,
  type WebhookEndpoint,
  type WebhookProvider,
} from '../storage/drive.js'
import type { WorkStepStatus } from '../storage/kernel.js'
import type { WorkItemRecord } from '../storage/work.js'
import { objectUri, parseObjectUri, spaceUri } from '../uri.js'
import type { ExternalLinkInput, WorkItems } from './items.js'
import { isRecord, itemUri, text } from './shared.js'

/** The largest report that is read. What the forges send is larger than anything read here. */
export const DEFAULT_WEBHOOK_MAX_BODY_BYTES = 1024 * 1024

/** The system's own number of a delivery: a UUID, a ULID, or the like. */
const DELIVERY_ID = /^[A-Za-z0-9_.:-]{8,128}$/
const SHA = /^[0-9a-f]{7,64}$/
const NUMBER = /^[1-9][0-9]{0,9}$/
/** How many objects of the Space one report may change. */
const TARGET_MAX = 50
/** How much of a description is read for what it names. */
const TEXT_MAX = 64 * 1024
const REF_MAX = 200
const TITLE_MAX = 500
const URL_MAX = 2000
const LABEL_MAX = 200
const DETAIL_MAX = 4000

interface ProviderShape {
  /** The headers that carry the system's own number of the delivery. The one to read first is named first. */
  delivery: readonly string[]
  event: readonly string[]
  /** `hmac`: the report is signed with the secret. `token`: the report says the secret itself. */
  proof: 'hmac' | 'token'
  /** Where the proof is read. */
  signature: readonly string[]
}

/**
 * How each system shows a report to be its own. GitHub signs with HMAC and
 * writes the digest in hex. Gitea and Forgejo do the same, and send a report
 * under every name a receiver might know it by. GitLab signs nothing: it says
 * the secret itself, and numbers a delivery so that a retry can be told from
 * a new report.
 */
const PROVIDERS: Record<WebhookProvider, ProviderShape> = {
  github: {
    delivery: ['x-github-delivery'],
    event: ['x-github-event'],
    proof: 'hmac',
    signature: ['x-hub-signature-256'],
  },
  gitlab: {
    delivery: ['webhook-id', 'idempotency-key', 'x-gitlab-event-uuid'],
    event: ['x-gitlab-event'],
    proof: 'token',
    signature: ['x-gitlab-token'],
  },
  gitea: {
    delivery: ['x-gitea-delivery', 'x-github-delivery', 'x-gogs-delivery'],
    event: ['x-gitea-event', 'x-github-event', 'x-gogs-event'],
    proof: 'hmac',
    signature: ['x-hub-signature-256', 'x-gitea-signature'],
  },
  forgejo: {
    delivery: ['x-forgejo-delivery', 'x-gitea-delivery', 'x-github-delivery', 'x-gogs-delivery'],
    event: ['x-forgejo-event', 'x-gitea-event', 'x-github-event', 'x-gogs-event'],
    proof: 'hmac',
    signature: ['x-hub-signature-256', 'x-forgejo-signature'],
  },
}

/** A report this host had already read. Nothing of it is kept. */
class Repeat extends Error {}

const words = (value: unknown, max: number): string =>
  typeof value === 'string' ? value.slice(0, max) : ''

const record = (value: unknown): Record<string, unknown> => (isRecord(value) ? value : {})

const hashOf = (value: unknown): string | null =>
  typeof value === 'string' && SHA.test(value) ? value : null

/** The number a system knows a merge request by. It is a number, and nothing else is read as one. */
const numberOf = (value: unknown): string => {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return String(value)
  return typeof value === 'string' && NUMBER.test(value) ? value : ''
}

/** The address a report gives, when it is a page on the web that carries no credentials. It is kept, and never opened. */
function webAddress(value: unknown): string {
  if (typeof value !== 'string' || !value.length || value.length > URL_MAX) return ''
  try {
    const url = new URL(value)
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return ''
    if (url.username || url.password) return ''
    return url.href
  } catch {
    return ''
  }
}

/**
 * The digest a signature header carries, as bytes. GitHub writes it in hex;
 * Gitea and Forgejo in base64url, which is not lower-cased as hex may be.
 */
function digestOf(value: string): Uint8Array | null {
  const said = value.trim().replace(/^sha256=/i, '')
  if (/^[0-9a-fA-F]{64}$/.test(said)) return new Uint8Array(Buffer.from(said.toLowerCase(), 'hex'))
  if (/^[A-Za-z0-9_-]{43}$/.test(said)) return new Uint8Array(Buffer.from(said, 'base64url'))
  return null
}

/** Whether two things of one length say the same, in the same time whether they do or where they stop saying it. */
function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) return false
  return timingSafeEqual(Buffer.from(left), Buffer.from(right))
}

const utf8 = (value: string): Uint8Array => new Uint8Array(Buffer.from(value, 'utf8'))

/** The first header of a request, among the names it may come under, that says something. */
function headerOf(
  names: readonly string[],
  headers: Readonly<Record<string, string>>,
): string | undefined {
  for (const name of names) {
    const value = headers[name]
    if (typeof value === 'string' && value.trim()) return value
  }
  return undefined
}

function readReport(body: Uint8Array): Record<string, unknown> {
  let parsed: unknown
  try {
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body))
  } catch {
    throw PlatformError.invalid('body', 'not_json')
  }
  if (!isRecord(parsed)) throw PlatformError.invalid('body', 'not_an_object')
  return parsed
}

/** A merge request, as far as the platform reads it. */
interface PullReport {
  number: string
  title: string
  /** `open`, `merged` or `closed`. */
  state: string
  /** What happened, in the system's own word. */
  action: string
  sha: string | null
  url: string
  /** The words in which work items and other objects are named. */
  text: string
}

function readPull(
  provider: WebhookProvider,
  event: string,
  body: Record<string, unknown>,
): PullReport | null {
  if (provider === 'gitlab') {
    if (body['object_kind'] !== 'merge_request') return null
    const attrs = record(body['object_attributes'])
    const title = words(attrs['title'], TITLE_MAX)
    // GitLab says `open` where the others say `opened`, and `merge` where they say `merged`.
    const action = words(attrs['action'], 32).toLowerCase() || 'updated'
    const state =
      action === 'merge' || attrs['state'] === 'merged'
        ? 'merged'
        : attrs['state'] === 'closed'
          ? 'closed'
          : 'open'
    return {
      number: numberOf(attrs['iid']),
      title,
      state,
      action,
      sha: hashOf(record(attrs['last_commit'])['id']),
      url: webAddress(attrs['url']),
      text: `${title}\n${words(attrs['description'], TEXT_MAX)}`,
    }
  }
  if (event !== 'pull_request' && event !== 'pull_request_target') return null
  const pull = record(body['pull_request'])
  const title = words(pull['title'], TITLE_MAX)
  const action = words(body['action'], 32).toLowerCase() || 'updated'
  const state =
    pull['merged'] === true || pull['merged_at']
      ? 'merged'
      : pull['state'] === 'closed'
        ? 'closed'
        : 'open'
  return {
    number: numberOf(pull['number'] ?? body['number']),
    title,
    state,
    action,
    sha: hashOf(record(pull['head'])['sha']),
    url: webAddress(pull['html_url'] ?? pull['url']),
    text: `${title}\n${words(pull['body'] ?? pull['description'], TEXT_MAX)}`,
  }
}

/** A pipeline, a workflow run or a commit status, as far as the platform reads it. */
interface CiReport {
  name: string
  /** How it went, in the system's own word. */
  status: string
  sha: string | null
  url: string
}

function readCi(
  provider: WebhookProvider,
  event: string,
  body: Record<string, unknown>,
): CiReport | null {
  const source =
    provider === 'gitlab'
      ? body['object_kind'] === 'pipeline'
        ? record(body['object_attributes'])
        : null
      : event === 'workflow_run'
        ? record(body['workflow_run'])
        : event === 'status'
          ? body
          : null
  if (!source) return null
  const said = words(source['conclusion'] ?? source['status'] ?? source['state'], 32)
  return {
    name: words(source['name'] ?? source['context'], LABEL_MAX) || 'ci',
    status: said.toLowerCase() || 'unknown',
    sha: hashOf(source['sha'] ?? source['head_sha']),
    url: webAddress(source['html_url'] ?? source['target_url'] ?? source['url']),
  }
}

/** How a step of work stands, from how the system says its check went. */
function stepOf(status: string): WorkStepStatus {
  if (['success', 'passed', 'succeeded', 'ok'].includes(status)) return 'completed'
  if (['failure', 'failed', 'error', 'cancelled', 'canceled', 'timed_out'].includes(status))
    return 'failed'
  if (['pending', 'queued', 'skipped'].includes(status)) return 'pending'
  return 'running'
}

/** Where a system posts to for a Space. A host mounts it under its own prefix. */
export const webhookPath = (provider: WebhookProvider, spaceId: string): string =>
  `/webhooks/${provider}/${spaceId}`

export interface WebhookOptions {
  /** The key the endpoints' secrets are sealed with, as made by `deriveSealingKey`. */
  sealingKey: Uint8Array
  runs: Pick<WorkRunService, 'start' | 'update' | 'step' | 'list' | 'steps'>
  now?: () => Date
  maxBodyBytes?: number
}

export interface WebhookReceipt {
  provider: string
  space_id: string
  /** The headers of the request, by lower-case name. */
  headers: Readonly<Record<string, string>>
  body: Uint8Array
}

/** What was done with a report. */
export type WebhookOutcome =
  | { duplicate: true; delivery_id: string }
  | {
      duplicate: false
      delivery_id: string
      event: string
      /** Whether anything of the Space was changed. */
      applied: boolean
      links: ExternalLinkRecord[]
      steps: number
      /** What the report was, when nothing was done with it. */
      ignored: string | null
    }

export interface RegisteredEndpoint {
  endpoint: WebhookEndpoint
  /** The secret the system signs with. It is said here once, and is never read again. */
  secret: string
  path: string
}

/** What applying a report changed. */
interface Applied {
  links: ExternalLinkRecord[]
  steps: number
  /** What the report was, when nothing was done with it. */
  ignored: string | null
}

export class WebhookService {
  private readonly now: () => Date
  private readonly maxBodyBytes: number

  constructor(
    private readonly ctx: PlatformModuleContext,
    private readonly items: WorkItems,
    private readonly options: WebhookOptions,
  ) {
    this.now = options.now ?? ctx.now
    this.maxBodyBytes = options.maxBodyBytes ?? DEFAULT_WEBHOOK_MAX_BODY_BYTES
  }

  // ---- Endpoints ----------------------------------------------------------

  /** Gives a Space an endpoint for a system. Whoever administers the Space may. The secret is given once. */
  async register(
    actor: ActorContext,
    input: { space_id: unknown; provider: unknown },
  ): Promise<RegisteredEndpoint> {
    const spaceId = text(input.space_id, 'space_id', 64)
    if (!isWebhookProvider(input.provider)) throw PlatformError.invalid('provider', 'unknown_value')
    const provider = input.provider
    const space = await this.items.access.space(spaceId)
    // An endpoint is where another system writes into a Space. Whoever administers the Space says there is one.
    if (!(await this.items.access.administers(actor, space))) throw PlatformError.denied('admin')
    const at = this.now().toISOString()
    // Thirty-two bytes of the platform's own. They are said once here, and kept sealed after.
    const secret = randomBytes(32).toString('base64url')
    const endpoint: WebhookEndpoint = {
      endpoint_id: newEndpointId(),
      space_id: spaceId,
      provider,
      secret_sealed: sealSecret(secret, this.options.sealingKey),
      created_by: actor.account_id,
      created_at: at,
    }
    await this.ctx.after.run(async () => {
      // A system has one endpoint in a Space. To register again is to give it a new secret.
      await this.ctx.repos.webhooks.deleteEndpoint(spaceId, provider)
      await this.ctx.repos.webhooks.putEndpoint(endpoint)
      await this.ctx.audit.record({
        actor,
        space_id: spaceId,
        action: 'webhook.register',
        target_uri: spaceUri(spaceId),
        after: JSON.stringify({ provider, endpoint_id: endpoint.endpoint_id }),
      })
    })
    return { endpoint, secret, path: webhookPath(provider, spaceId) }
  }

  /** Takes a Space's endpoint for a system away. What was already read stays read. */
  async unregister(
    actor: ActorContext,
    input: { space_id: unknown; provider: unknown },
  ): Promise<boolean> {
    const spaceId = text(input.space_id, 'space_id', 64)
    if (!isWebhookProvider(input.provider)) throw PlatformError.invalid('provider', 'unknown_value')
    const provider = input.provider
    const space = await this.items.access.space(spaceId)
    if (!(await this.items.access.administers(actor, space))) throw PlatformError.denied('admin')
    return this.ctx.after.run(async () => {
      const removed = await this.ctx.repos.webhooks.deleteEndpoint(spaceId, provider)
      if (removed)
        await this.ctx.audit.record({
          actor,
          space_id: spaceId,
          action: 'webhook.unregister',
          target_uri: spaceUri(spaceId),
          before: JSON.stringify({ provider }),
        })
      return removed
    })
  }

  /** Forgets the numbers of the deliveries received before `before`. A report kept longer than that could be read twice. */
  forgetDeliveries(before: Date): Promise<number> {
    return this.ctx.repos.webhooks.forgetDeliveries(before.toISOString())
  }

  // ---- Reports ------------------------------------------------------------

  /** Reads what a system posted to a Space's endpoint. */
  async receive(receipt: WebhookReceipt): Promise<WebhookOutcome> {
    // A system the platform does not read is told nothing about what a Space has.
    if (!isWebhookProvider(receipt.provider)) throw new PlatformError('not_found')
    const provider = receipt.provider
    const spaceId = text(receipt.space_id, 'space_id', 64)
    const endpoint = await this.ctx.repos.webhooks.getEndpoint(spaceId, provider)
    // A Space that registered no endpoint for that system has no path for it.
    if (!endpoint) throw new PlatformError('not_found')
    const body = receipt.body instanceof Uint8Array ? receipt.body : new Uint8Array(0)
    if (body.byteLength > this.maxBodyBytes)
      throw new PlatformError('payload_too_large', {
        details: { limit: 'webhook_body', max_bytes: this.maxBodyBytes },
      })
    const shape = PROVIDERS[provider]
    const proof = (names: readonly string[]) => headerOf(names, receipt.headers)
    this.requireProof(shape, proof, endpoint, body)
    const deliveryId = (proof(shape.delivery) ?? '').trim()
    // The system's own number of the report is what tells a retry from a new report.
    if (!DELIVERY_ID.test(deliveryId)) throw PlatformError.invalid('delivery_id', 'required')
    const report = readReport(body)
    const event =
      provider === 'gitlab'
        ? words(report['object_kind'], 64).toLowerCase() || 'unknown'
        : (proof(shape.event) ?? '').trim().toLowerCase() || 'unknown'
    const actor = await this.speakerOf(endpoint, spaceId)
    const receivedAt = this.now().toISOString()
    const applied = await this.ctx.after
      .run(async (schedule) => {
        const done = await this.apply(actor, spaceId, provider, event, report, schedule)
        // Written down last, in the same transaction as what the report changed: either both stand, or neither.
        const first = await this.ctx.repos.webhooks.recordDelivery({
          space_id: spaceId,
          provider,
          delivery_id: deliveryId,
          received_at: receivedAt,
          result: done.ignored === null ? 'applied' : 'ignored',
        })
        if (!first) throw new Repeat()
        await this.ctx.audit.record({
          actor,
          space_id: spaceId,
          action: 'webhook.receive',
          target_uri: spaceUri(spaceId),
          after: JSON.stringify({
            provider,
            delivery_id: deliveryId,
            event,
            links: done.links.length,
            steps: done.steps,
            ignored: done.ignored,
          }),
        })
        return done
      })
      .catch((error: unknown) => {
        // The report was read before. What this reading wrote is rolled back with it.
        if (error instanceof Repeat) return null
        throw error
      })
    if (!applied) return { duplicate: true, delivery_id: deliveryId }
    return {
      duplicate: false,
      delivery_id: deliveryId,
      event,
      applied: applied.ignored === null,
      links: applied.links,
      steps: applied.steps,
      ignored: applied.ignored,
    }
  }

  /**
   * Refuses, as one refusal, a report not shown to be the system's own. A
   * missing proof and a wrong one are not told apart.
   */
  private requireProof(
    shape: ProviderShape,
    proof: (names: readonly string[]) => string | undefined,
    endpoint: WebhookEndpoint,
    body: Uint8Array,
  ): void {
    let secret: string
    try {
      secret = openSecret(endpoint.secret_sealed, this.options.sealingKey)
    } catch {
      // An endpoint whose secret cannot be opened was sealed with another key. No report can be shown to be its own.
      throw new PlatformError('unauthorized', { details: { signature: 'unverified' } })
    }
    const refused = (): PlatformError =>
      new PlatformError('unauthorized', { details: { signature: 'unverified' } })
    if (shape.proof === 'token') {
      const said = proof(shape.signature)
      if (said === undefined || !sameBytes(utf8(said), utf8(secret))) throw refused()
      return
    }
    const made = new Uint8Array(createHmac('sha256', secret).update(body).digest())
    for (const name of shape.signature) {
      const said = proof([name])
      if (said === undefined) continue
      const digest = digestOf(said)
      if (digest && sameBytes(digest, made)) return
    }
    throw refused()
  }

  /** The account that registered the endpoint, in whose name what a system reports is written. */
  private async speakerOf(endpoint: WebhookEndpoint, spaceId: string): Promise<ActorContext> {
    const account = await this.ctx.repos.accounts.getAccount(endpoint.created_by)
    const space = await this.ctx.spaces.space(spaceId)
    // An endpoint whose registrar can no longer administer the Space writes nothing more into it.
    if (!account || account.status !== 'active' || !space) throw notRegistrar()
    const actor = actorOf(account)
    if (!(await this.items.access.administers(actor, space))) throw notRegistrar()
    return actor
  }

  /** What a report changes in the Space. The caller is in its transaction. */
  private async apply(
    actor: ActorContext,
    spaceId: string,
    provider: WebhookProvider,
    event: string,
    report: Record<string, unknown>,
    schedule: ScheduleEffect,
  ): Promise<Applied> {
    const nothing = (ignored: string): Applied => ({ links: [], steps: 0, ignored })
    const pull = readPull(provider, event, report)
    if (pull)
      return NUMBER.test(pull.number)
        ? this.applyPull(actor, spaceId, provider, pull, schedule)
        : nothing('no_number')
    const ci = readCi(provider, event, report)
    if (ci) return this.applyCi(actor, spaceId, provider, ci, schedule)
    // A report of a kind nothing is taken from is read, and kept as read.
    return nothing('event')
  }

  /** Links a merge request to the objects of the Space it names, and reports what happened to it on the work items among them. */
  private async applyPull(
    actor: ActorContext,
    spaceId: string,
    provider: WebhookProvider,
    pull: PullReport,
    schedule: ScheduleEffect,
  ): Promise<Applied> {
    const link: ExternalLinkInput = {
      provider,
      kind: 'pr',
      external_ref: `#${pull.number}`.slice(0, REF_MAX),
      title: pull.title,
      url: pull.url,
      status: pull.state,
      meta: { action: pull.action, sha: pull.sha },
    }
    const targets = await this.targetsOf(spaceId, pull.text)
    if (!targets.length) return { links: [], steps: 0, ignored: 'names_nothing' }
    const done: Applied = { links: [], steps: 0, ignored: null }
    for (const [uri, item] of targets.slice(0, TARGET_MAX)) {
      // What the registrar may not speak about in the Space is not spoken about, whoever named it.
      if (!(await this.ctx.access.can(actor, uri, 'comment').catch(() => false))) continue
      done.links.push(await this.items.writeExternalLinkOn(actor, uri, link, schedule))
      if (!item) continue
      await this.reportStep(
        actor,
        item,
        `${provider}:pr:${pull.number}`,
        `${provider} #${pull.number}: ${pull.title}`.slice(0, TITLE_MAX),
        pull.action || 'updated',
        pull.state === 'merged' ? 'completed' : pull.state === 'closed' ? 'failed' : 'running',
        `sha=${pull.sha ?? '-'} state=${pull.state}`,
        // A merge request that is merged is the work of it over. The run that kept it is closed with it.
        pull.state === 'merged',
      )
      done.steps += 1
    }
    if (!done.links.length) return { links: [], steps: 0, ignored: 'not_allowed' }
    return done
  }

  /** Links a check to the merge requests of its commit, and reports how it went on their work items. */
  private async applyCi(
    actor: ActorContext,
    spaceId: string,
    provider: WebhookProvider,
    ci: CiReport,
    schedule: ScheduleEffect,
  ): Promise<Applied> {
    // A check is about the merge requests of its commit. One that says no commit is about nothing here.
    if (!ci.sha) return { links: [], steps: 0, ignored: 'no_commit' }
    const pulls = (await this.ctx.repos.externalLinks.listByKind(spaceId, 'pr')).filter(
      (link) => link.provider === provider && link.meta['sha'] === ci.sha,
    )
    if (!pulls.length) return { links: [], steps: 0, ignored: 'no_pull_request' }
    const link: ExternalLinkInput = {
      provider,
      kind: 'ci',
      external_ref: `${ci.name}@${ci.sha.slice(0, 12)}`.slice(0, REF_MAX),
      title: ci.name,
      url: ci.url,
      status: ci.status,
      meta: { sha: ci.sha },
    }
    const done: Applied = { links: [], steps: 0, ignored: null }
    // Every merge request of that commit, by the object each hangs by.
    const byObject = new Map<string, ExternalLinkRecord[]>()
    for (const link of pulls)
      byObject.set(link.object_uri, [...(byObject.get(link.object_uri) ?? []), link])
    for (const [uri, links] of byObject) {
      if (!(await this.ctx.access.can(actor, uri, 'comment').catch(() => false))) continue
      done.links.push(await this.items.writeExternalLinkOn(actor, uri, link, schedule))
      const object = parseObjectUri(uri)
      const item =
        object?.module === 'work' ? await this.ctx.repos.works.getItem(object.object_id) : undefined
      if (!item) continue
      for (const ref of new Set(links.map(({ external_ref }) => external_ref)))
        await this.reportStep(
          actor,
          item,
          `${provider}:pr:${ref.replace(/^#/, '')}`,
          `${provider} ${ref}`.slice(0, TITLE_MAX),
          `ci: ${ci.name}`.slice(0, LABEL_MAX),
          stepOf(ci.status),
          `sha=${ci.sha} status=${ci.status}`.slice(0, DETAIL_MAX),
          false,
        )
      done.steps += 1
    }
    if (!done.links.length) return { links: [], steps: 0, ignored: 'not_allowed' }
    return done
  }

  /**
   * The objects of the Space a text names, by a work item's short key or by
   * its canonical URI. An item is given back with what else it is; any other
   * object only by its URI, once the module that owns it says it is there.
   */
  private async targetsOf(
    spaceId: string,
    text: string,
  ): Promise<Array<[string, WorkItemRecord | null]>> {
    const targets = new Map<string, WorkItemRecord | null>()
    for (const key of mentionedWorkKeys(text)) {
      const item = await this.ctx.repos.works.byKey(spaceId, key)
      if (item) targets.set(itemUri(item), item)
    }
    for (const mentioned of mentionedObjectUris(text)) {
      const object = parseObjectUri(mentioned)
      // A URI of another Space names nothing of this one.
      if (!object || object.space_id !== spaceId) continue
      const uri = objectUri(object.module, object.space_id, object.object_id)
      if (targets.has(uri)) continue
      if (object.module === 'work') {
        const item = await this.ctx.repos.works.getItem(object.object_id)
        if (item) targets.set(uri, item)
        continue
      }
      if (await this.ctx.modules.objectTitle(uri)) targets.set(uri, null)
    }
    return [...targets]
  }

  /**
   * Reports a step of the work on an item, in the run a merge request has
   * there. The same step reported again — a delivery that came twice under
   * two numbers — replaces itself instead of standing twice.
   */
  private async reportStep(
    actor: ActorContext,
    item: WorkItemRecord,
    ref: string,
    title: string,
    label: string,
    status: WorkStepStatus,
    detail: string,
    finished: boolean,
  ): Promise<void> {
    const runs = await this.options.runs.list(actor, itemUri(item))
    const known = runs.find(({ external_session_ref }) => external_session_ref === ref)
    // A merge request has one run on an item. The first report of it opens the run.
    const run =
      known ??
      (await this.options.runs.start(actor, {
        space_id: item.space_id,
        target_uri: itemUri(item),
        title,
        external_session_ref: ref,
      }))
    const again = (await this.options.runs.steps(actor, run.run_id)).find(
      (step) => step.label === label && (step.detail ?? '') === detail,
    )
    await this.options.runs.step(actor, run.run_id, {
      ...(again ? { step_id: again.step_id } : {}),
      label,
      status,
      detail,
    })
    if (finished && run.status !== 'completed' && run.status !== 'failed')
      await this.options.runs.update(actor, run.run_id, { status: 'completed' })
  }
}

const isWebhookProvider = (value: unknown): value is WebhookProvider =>
  typeof value === 'string' && (WEBHOOK_PROVIDERS as readonly string[]).includes(value)

const notRegistrar = (): PlatformError =>
  new PlatformError('permission_denied', { details: { reason: 'registrar' } })
