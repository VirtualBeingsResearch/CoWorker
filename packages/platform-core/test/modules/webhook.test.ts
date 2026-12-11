/**
 * What other systems tell a Space. A report is shown to be the system's own
 * before any of it is read, is read once, and what it changes is written
 * whole or not at all (TC-SEC-05, TC-MOD-05.1).
 */
import { createHmac } from 'node:crypto'
import { Hono } from 'hono'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PlatformError } from '../../src/errors.js'
import { objectRoutes, webhookRoutes } from '../../src/kernel/index.js'
import type { ProjectRecord, WorkItemRecord } from '../../src/storage/index.js'
import { objectUri } from '../../src/uri.js'
import { DEFAULT_WEBHOOK_MAX_BODY_BYTES } from '../../src/work/index.js'
import {
  ADMIN,
  AGENT,
  NICK,
  OTHER,
  OUTSIDER,
  SPACE,
  actor,
  type ModulesHarness,
} from './harness.js'
import { openModules } from './harness.js'

let h: ModulesHarness
let project: ProjectRecord
let item: WorkItemRecord
let secret: string

beforeEach(async () => {
  h = await openModules()
  project = await h.modules.work.projects.createProject(actor(NICK), {
    space_id: SPACE,
    project_key: 'core',
    name: 'Core',
  })
  item = await h.modules.work.items.create(actor(ADMIN), {
    project_id: project.project_id,
    title: 'Reconnect with backoff',
  })
  secret = (await h.webhooks.register(actor(ADMIN), { space_id: SPACE, provider: 'github' })).secret
})
afterEach(async () => {
  await h.close()
})

const outcome = async (run: () => Promise<unknown>) => {
  try {
    await run()
    return 'passed'
  } catch (thrown) {
    return thrown
  }
}

const json = (value: unknown) => new TextEncoder().encode(JSON.stringify(value))
const sha = (n: number) => n.toString(16).padStart(40, '0')
const digest = (key: string, body: Uint8Array) =>
  createHmac('sha256', key).update(body).digest('hex')
const signed = (key: string, body: Uint8Array) => `sha256=${digest(key, body)}`
/** The numbers GitHub gives its deliveries. */
const id = (n: number) => `72d3162e-cc78-11e3-81ab-4c9367dc${String(n).padStart(4, '0')}`

const ITEM_URI = () => objectUri('work', SPACE, item.item_id)

/** A pull request as GitHub posts it. */
const pull = (action: string, extra: Record<string, unknown> = {}) => ({
  action,
  number: 7,
  pull_request: {
    number: 7,
    title: 'Fix: reconnect with backoff',
    body: 'Fixes #CORE-1.',
    state: 'open',
    head: { sha: sha(1) },
    html_url: 'https://github.com/acme/core/pull/7',
    ...extra,
  },
})

/** Posts a report to the Space's GitHub endpoint, signed as GitHub signs. */
const fromGithub = (body: unknown, headers: Record<string, string> = {}, delivery = id(1)) => {
  const encoded = json(body)
  return h.webhooks.receive({
    provider: 'github',
    space_id: SPACE,
    headers: {
      'x-github-event': 'pull_request',
      'x-github-delivery': delivery,
      'x-hub-signature-256': signed(secret, encoded),
      ...headers,
    },
    body: encoded,
  })
}

const external = () =>
  h.modules.work.items.links(actor(ADMIN), item.item_id).then(({ external }) => external)
const runs = async () => {
  const found = await h.kernel.runs.list(actor(ADMIN), ITEM_URI())
  return Promise.all(
    found.map(async (run) => ({ run, steps: await h.kernel.runs.steps(actor(ADMIN), run.run_id) })),
  )
}

const envelope = (code: string, details?: Record<string, unknown>) => ({
  error: { code, message: expect.any(String), ...(details ? { details } : {}) },
})

describe('an endpoint', () => {
  it('is registered by whoever administers the Space, and its secret is kept sealed', async () => {
    expect(
      await outcome(() =>
        h.webhooks.register(actor(OTHER), { space_id: SPACE, provider: 'github' }),
      ),
    ).toMatchObject({ code: 'permission_denied', details: { action: 'admin' } })
    expect(
      await outcome(() =>
        h.webhooks.register(actor(ADMIN), { space_id: SPACE, provider: 'bitbucket' }),
      ),
    ).toMatchObject({ code: 'invalid_params', details: { provider: 'unknown_value' } })
    const kept = await h.kernel.repos.webhooks.getEndpoint(SPACE, 'github')
    expect(kept).toMatchObject({ created_by: ADMIN.account_id })
    // The secret is given once, and kept sealed: not as anything can be read.
    expect(kept!.secret_sealed).toMatch(/^v1\./)
    expect(kept!.secret_sealed).not.toContain(secret)
    expect(secret).toMatch(/^[A-Za-z0-9_-]{43}$/)
  })

  it('is one for a system in a Space: to register again is to give it a new secret', async () => {
    const again = await h.webhooks.register(actor(ADMIN), { space_id: SPACE, provider: 'github' })
    expect(again.secret).not.toBe(secret)
    expect(again.path).toBe('/webhooks/github/team')
    const before = await h.kernel.repos.webhooks.getEndpoint(SPACE, 'github')
    expect(before?.endpoint_id).toBe(again.endpoint.endpoint_id)
    // The old secret shows nothing now.
    expect(await outcome(() => fromGithub(pull('opened')))).toMatchObject({ code: 'unauthorized' })
    secret = again.secret
    expect(await fromGithub(pull('opened'))).toMatchObject({ duplicate: false, applied: true })
  })

  it('is taken away, and what was read stays read', async () => {
    expect(await fromGithub(pull('opened'))).toMatchObject({ applied: true })
    expect(await h.webhooks.unregister(actor(ADMIN), { space_id: SPACE, provider: 'github' })).toBe(
      true,
    )
    expect(await h.webhooks.unregister(actor(ADMIN), { space_id: SPACE, provider: 'github' })).toBe(
      false,
    )
    expect(
      await outcome(() =>
        h.webhooks.unregister(actor(OTHER), { space_id: SPACE, provider: 'github' }),
      ),
    ).toMatchObject({ code: 'permission_denied' })
    expect(await outcome(() => fromGithub(pull('opened')))).toMatchObject({ code: 'not_found' })
    expect(await external()).toHaveLength(1)
  })
})

describe('a report', () => {
  it('is refused before any of it is read, unless it is shown to be the system’s own (TC-SEC-05)', async () => {
    const told = h.events.length
    const audited = (await h.kernel.repos.audit.list(SPACE)).length
    const opened = pull('opened')
    const refused: Array<[() => Promise<unknown>, string, Record<string, unknown>?]> = [
      // No signature, a wrong one, and one over other bytes: one refusal, that says nothing about which.
      [
        () => fromGithub(opened, { 'x-hub-signature-256': '' }),
        'unauthorized',
        { signature: 'unverified' },
      ],
      [
        () => fromGithub(opened, { 'x-hub-signature-256': `sha256=${'0'.repeat(64)}` }),
        'unauthorized',
        { signature: 'unverified' },
      ],
      [
        () => fromGithub(opened, { 'x-hub-signature-256': `sha1=${digest(secret, json(opened))}` }),
        'unauthorized',
        { signature: 'unverified' },
      ],
      [
        () => fromGithub(opened, { 'x-hub-signature-256': signed('not-the-secret', json(opened)) }),
        'unauthorized',
        { signature: 'unverified' },
      ],
      // A system the platform does not read, and a Space that registered no endpoint for the system.
      [
        () =>
          h.webhooks.receive({
            provider: 'bitbucket',
            space_id: SPACE,
            headers: {},
            body: json(opened),
          }),
        'not_found',
      ],
      [
        () =>
          h.webhooks.receive({
            provider: 'gitea',
            space_id: SPACE,
            headers: {
              'x-gitea-delivery': id(1),
              'x-hub-signature-256': signed(secret, json(opened)),
            },
            body: json(opened),
          }),
        'not_found',
      ],
      // The system's own number of the delivery is what tells a retry from a new report.
      [
        () => fromGithub(opened, { 'x-github-delivery': '' }),
        'invalid_params',
        { delivery_id: 'required' },
      ],
      [
        () => fromGithub(opened, { 'x-github-delivery': 'short' }),
        'invalid_params',
        { delivery_id: 'required' },
      ],
    ]
    for (const [at, [send, code, details]] of refused.entries())
      expect(await outcome(send), `refusal ${at}`).toMatchObject({ code, details })

    // Too large to be read, though it is signed as it should be.
    const huge = json({ padding: 'x'.repeat(DEFAULT_WEBHOOK_MAX_BODY_BYTES) })
    expect(
      await outcome(() =>
        h.webhooks.receive({
          provider: 'github',
          space_id: SPACE,
          headers: {
            'x-github-event': 'push',
            'x-github-delivery': id(1),
            'x-hub-signature-256': signed(secret, huge),
          },
          body: huge,
        }),
      ),
    ).toMatchObject({ code: 'payload_too_large' })
    expect(await outcome(() => fromGithub('not a report'))).toMatchObject({
      code: 'invalid_params',
      details: { body: 'not_an_object' },
    })
    // Nothing of what was refused changed anything, and nothing was told.
    expect(await external()).toEqual([])
    expect(await runs()).toEqual([])
    expect(await h.kernel.repos.audit.list(SPACE)).toHaveLength(audited)
    expect(h.events).toHaveLength(told)
  })

  it('links a merge request to what it names, and reports what happened to it on the work items (TC-MOD-05.1)', async () => {
    // A second item, named by its URI and not by its key, and a file of the drive.
    const other = await h.modules.work.items.create(actor(ADMIN), {
      project_id: project.project_id,
      title: 'Other',
    })
    const file = await h.modules.drive.drive.upload(actor(AGENT), {
      space_id: SPACE,
      name: 'notes.md',
      data: new TextEncoder().encode('# Notes'),
    })
    const otherUri = objectUri('work', SPACE, other.item_id)
    const fileUri = objectUri('drive', SPACE, file.node_id)
    const first = await fromGithub(
      pull('opened', { body: `Fixes #CORE-1, and ${otherUri}, and ${fileUri} too.` }),
    )
    expect(first).toMatchObject({
      duplicate: false,
      delivery_id: id(1),
      event: 'pull_request',
      applied: true,
      steps: 2,
    })
    expect(await external()).toMatchObject([
      {
        provider: 'github',
        kind: 'pr',
        external_ref: '#7',
        status: 'open',
        title: 'Fix: reconnect with backoff',
        url: 'https://github.com/acme/core/pull/7',
        meta: { action: 'opened', sha: sha(1) },
      },
    ])
    expect((await h.modules.work.items.links(actor(ADMIN), other.item_id)).external).toHaveLength(1)
    expect(
      (await h.modules.drive.drive.links(actor(ADMIN), file.node_id)).external.map(
        ({ kind }) => kind,
      ),
    ).toEqual(['pr'])

    const { run, steps } = (await runs())[0]!
    expect(run).toMatchObject({
      target_uri: ITEM_URI(),
      actor_id: ADMIN.account_id,
      title: 'github #7: Fix: reconnect with backoff',
      status: 'in_progress',
      external_session_ref: 'github:pr:7',
    })
    expect(steps).toMatchObject([{ seq: 1, label: 'opened', status: 'running' }])
    // The item reads with what the system said of it.
    const shown = await h.modules.work.projectObject(actor(OTHER), ITEM_URI(), {
      include: ['external_links', 'runs'],
    })
    expect(shown.body_markdown).toContain('- pr github #7 status=open Fix: reconnect with backoff')
    expect(shown.body_markdown).toContain('github #7: Fix: reconnect with backoff')

    // Pushed to again: the same merge request, brought up to date, and another step.
    await fromGithub(pull('synchronize', { head: { sha: sha(2) } }), {}, id(2))
    expect(await external()).toMatchObject([
      { status: 'open', meta: { action: 'synchronize', sha: sha(2) } },
    ])
    expect((await runs())[0]?.steps).toMatchObject([
      { seq: 1, label: 'opened', status: 'running' },
      { seq: 2, label: 'synchronize', status: 'running', detail: `sha=${sha(2)} state=open` },
    ])
    // Merged: the work the merge request was is over, and the run is closed with it.
    await fromGithub(pull('closed', { merged: true, head: { sha: sha(2) } }), {}, id(3))
    expect(await external()).toMatchObject([{ status: 'merged' }])
    const last = await runs()
    expect(last).toHaveLength(1)
    expect(last[0]?.run.status).toBe('completed')
    expect(last[0]?.steps.at(-1)).toMatchObject({ label: 'closed', status: 'completed' })
    expect(h.failures).toEqual([])
  })

  it('is read, and kept as read, when it names nothing of the Space or is of a kind nothing is taken from', async () => {
    expect(
      await fromGithub(pull('opened', { body: 'Fixes #CORE-99, which is nobody’s.' })),
    ).toMatchObject({
      duplicate: false,
      applied: false,
      ignored: 'names_nothing',
    })
    expect(
      await fromGithub(
        { ref: 'refs/heads/main', after: sha(3) },
        { 'x-github-event': 'push' },
        id(2),
      ),
    ).toMatchObject({
      duplicate: false,
      applied: false,
      ignored: 'event',
    })
    const read = (await h.kernel.repos.audit.list(SPACE)).filter(
      ({ action }) => action === 'webhook.receive',
    )
    // Newest first: each says what it was that nothing was done with.
    expect(read).toMatchObject([
      { after_summary: expect.stringContaining('"ignored":"event"') },
      { after_summary: expect.stringContaining('"ignored":"names_nothing"') },
    ])
    expect(await runs()).toEqual([])
  })

  it('is read once: the same delivery again changes nothing (TC-SEC-05)', async () => {
    const body = pull('opened')
    expect(await fromGithub(body)).toMatchObject({ duplicate: false, applied: true })
    const told = h.events.length
    const audited = (await h.kernel.repos.audit.list(SPACE)).length
    expect(await fromGithub(body)).toEqual({ duplicate: true, delivery_id: id(1) })
    expect(await fromGithub(body)).toEqual({ duplicate: true, delivery_id: id(1) })
    expect(h.events).toHaveLength(told)
    expect(await h.kernel.repos.audit.list(SPACE)).toHaveLength(audited)
    expect(await external()).toHaveLength(1)
    expect((await runs())[0]?.steps).toHaveLength(1)
    // Under another number the same report is another report: the same step does not stand twice.
    expect(await fromGithub(body, {}, id(2))).toMatchObject({ duplicate: false, applied: true })
    expect((await runs())[0]?.steps).toHaveLength(1)
    // The numbers are kept as long as a report could be sent again, and forgotten after.
    await h.webhooks.forgetDeliveries(new Date('2029-01-01T00:00:00.000Z'))
    expect(await fromGithub(body)).toMatchObject({ duplicate: false })
  })

  it('changes nothing unless what it changed and its number can be written together', async () => {
    // The number cannot be written down this time: the report is not read.
    vi.spyOn(h.kernel.repos.webhooks, 'recordDelivery').mockResolvedValueOnce(false)
    expect(await fromGithub(pull('opened'))).toEqual({ duplicate: true, delivery_id: id(1) })
    expect(await external()).toEqual([])
    expect(await runs()).toEqual([])
    expect(await h.kernel.repos.audit.list(SPACE, { target_uri: ITEM_URI() })).toMatchObject([
      { action: 'work.create' },
    ])
    expect(h.told('external_link.updated')).toEqual([])
    expect(h.told('work.run.updated')).toEqual([])
    vi.restoreAllMocks()
    expect(await fromGithub(pull('opened'))).toMatchObject({ duplicate: false, applied: true })
  })

  it('is written in the name of whoever registered the endpoint, and only while they administer the Space', async () => {
    // The registrar is made an ordinary member of the Space.
    const member = h.space.members.find(({ actor: who }) => who === ADMIN.account_id)!
    member.role = 'member'
    member.tag_ids = []
    expect(await outcome(() => fromGithub(pull('opened')))).toMatchObject({
      code: 'permission_denied',
      details: { reason: 'registrar' },
    })
    expect(await external()).toEqual([])
    expect(await runs()).toEqual([])
    member.role = 'admin'
    expect(await fromGithub(pull('opened'))).toMatchObject({ applied: true })
  })
})

describe('a check', () => {
  it('is linked to the merge requests of its commit, and how it went is a step of their work', async () => {
    const status = json({
      sha: sha(9),
      status: 'success',
      context: 'build',
      target_url: 'https://ci.example.test/acme/9',
    })
    const send = (body: Uint8Array, event: string, delivery: string) =>
      h.webhooks.receive({
        provider: 'github',
        space_id: SPACE,
        headers: {
          'x-github-event': event,
          'x-github-delivery': delivery,
          'x-hub-signature-256': signed(secret, body),
        },
        body,
      })
    // A check is about the merge requests of its commit. Before there is one, it is about nothing here.
    expect(await send(status, 'status', id(1))).toMatchObject({
      applied: false,
      ignored: 'no_pull_request',
    })
    await fromGithub(pull('synchronize', { head: { sha: sha(9) } }), {}, id(2))
    const run = json({
      workflow_run: {
        name: 'ci',
        status: 'completed',
        conclusion: 'success',
        head_sha: sha(9),
        html_url: 'https://github.com/acme/core/actions/runs/1',
      },
    })
    expect(await send(run, 'workflow_run', id(3))).toMatchObject({
      event: 'workflow_run',
      applied: true,
      steps: 1,
    })
    expect(
      (await external()).map(({ kind, external_ref, status }) => ({ kind, external_ref, status })),
    ).toMatchObject([
      { kind: 'pr', external_ref: '#7', status: 'open' },
      { kind: 'ci', external_ref: `ci@${sha(9).slice(0, 12)}`, status: 'success' },
    ])
    expect((await runs())[0]?.steps.at(-1)).toMatchObject({ label: 'ci: ci', status: 'completed' })
    // The same check, sent again under another number, is one step.
    expect(await send(run, 'workflow_run', id(4))).toMatchObject({ applied: true })
    expect((await runs())[0]?.steps).toHaveLength(2)
    // The commit status says the same of the same commit: one more link, the same step.
    expect(await send(status, 'status', id(5))).toMatchObject({ applied: true })
    expect((await external()).map(({ external_ref }) => external_ref)).toEqual([
      '#7',
      `ci@${sha(9).slice(0, 12)}`,
      `build@${sha(9).slice(0, 12)}`,
    ])
    expect((await runs())[0]?.steps).toHaveLength(3)
  })
})

describe('each system', () => {
  it('is read as it shows a report is its own: GitLab says the secret itself, and numbers its deliveries', async () => {
    const { secret: token } = await h.webhooks.register(actor(ADMIN), {
      space_id: SPACE,
      provider: 'gitlab',
    })
    const body = json({
      object_kind: 'merge_request',
      object_attributes: {
        iid: 12,
        title: 'Fix: reconnect with backoff',
        description: 'Fixes CORE-1.',
        state: 'opened',
        action: 'open',
        url: 'https://gitlab.com/acme/core/-/merge_requests/12',
        last_commit: { id: sha(5) },
      },
    })
    const send = (headers: Record<string, string>) =>
      h.webhooks.receive({ provider: 'gitlab', space_id: SPACE, headers, body })
    expect(await outcome(() => send({ 'x-gitlab-event': 'Merge Request Hook' }))).toMatchObject({
      code: 'unauthorized',
    })
    expect(await outcome(() => send({ 'x-gitlab-token': `${token}x` }))).toMatchObject({
      code: 'unauthorized',
    })
    // A GitLab older than the one that numbers its deliveries cannot have a report read twice or once too many.
    expect(await outcome(() => send({ 'x-gitlab-token': token }))).toMatchObject({
      code: 'invalid_params',
      details: { delivery_id: 'required' },
    })
    expect(
      await send({ 'x-gitlab-token': token, 'idempotency-key': '01JTESTIDEMPOTENCY00000000' }),
    ).toMatchObject({ duplicate: false, event: 'merge_request', applied: true })
    expect(await external()).toMatchObject([
      {
        provider: 'gitlab',
        external_ref: '#12',
        status: 'open',
        meta: { action: 'open', sha: sha(5) },
      },
    ])
    // The same delivery under the name GitLab gives it since `webhook-id` was added.
    expect(
      await send({ 'x-gitlab-token': token, 'webhook-id': '01JTESTIDEMPOTENCY00000000' }),
    ).toEqual({
      duplicate: true,
      delivery_id: '01JTESTIDEMPOTENCY00000000',
    })
    // A pipeline of that commit.
    const pipeline = json({
      object_kind: 'pipeline',
      object_attributes: { name: 'build', sha: sha(5), status: 'failed' },
    })
    expect(
      await h.webhooks.receive({
        provider: 'gitlab',
        space_id: SPACE,
        headers: { 'x-gitlab-token': token, 'x-gitlab-event-uuid': '01JTESTPIPELINE000000000000' },
        body: pipeline,
      }),
    ).toMatchObject({ event: 'pipeline', applied: true })
    expect((await runs())[0]?.steps.at(-1)).toMatchObject({ label: 'ci: build', status: 'failed' })
  })

  it('is read as it shows a report is its own: Gitea and Forgejo sign, and send it under every name a receiver knows', async () => {
    for (const [provider, delivery, event, suffix] of [
      ['gitea', 'x-gitea-delivery', 'x-gitea-event', 'd001'],
      ['forgejo', 'x-forgejo-delivery', 'x-forgejo-event', 'd002'],
    ] as const) {
      const { secret: key } = await h.webhooks.register(actor(ADMIN), { space_id: SPACE, provider })
      const body = json({
        action: 'opened',
        number: 21,
        pull_request: {
          title: 'Fixes #CORE-1',
          body: '',
          state: 'open',
          head: { sha: sha(6) },
          html_url: `https://${provider}.example.test/acme/core/pulls/21`,
        },
      })
      // The digest is written in base64url, as these write it, and in hex too.
      const inBase64 = createHmac('sha256', key).update(body).digest('base64url')
      const send = (headers: Record<string, string>) =>
        h.webhooks.receive({ provider, space_id: SPACE, headers, body })
      const deliveryId = `f6266f16-1bf3-46a5-9ea4-602e06ea${suffix}`
      expect(
        await send({
          [delivery]: deliveryId,
          [event]: 'pull_request',
          'x-hub-signature-256': `sha256=${inBase64}`,
        }),
      ).toMatchObject({ duplicate: false, event: 'pull_request', applied: true })
      expect(
        await send({
          [delivery]: deliveryId,
          [event]: 'pull_request',
          'x-hub-signature-256': `sha256=${digest(key, body)}`,
        }),
      ).toEqual({ duplicate: true, delivery_id: deliveryId })
      // Refused without a signature, whoever it says sent it.
      expect(
        await outcome(() =>
          send({ [delivery]: `${deliveryId}0`, 'x-github-event': 'pull_request' }),
        ),
      ).toMatchObject({
        code: 'unauthorized',
      })
      // Under the names of the others it sends it by.
      expect(
        await send({
          'x-github-delivery': `${deliveryId}1`,
          'x-github-event': 'pull_request',
          'x-hub-signature-256': signed(key, body),
        }),
      ).toMatchObject({ duplicate: false, applied: true })
    }
    expect(
      (await external()).map(({ provider, external_ref }) => ({ provider, external_ref })),
    ).toMatchObject([
      { provider: 'gitea', external_ref: '#21' },
      { provider: 'forgejo', external_ref: '#21' },
    ])
  })
})

describe('the routes', () => {
  it('answer a report the way it was read, in the platform’s one error shape', async () => {
    const app = new Hono()
    app.route('/', webhookRoutes({ receive: (receipt) => h.webhooks.receive(receipt) }))
    const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
      app.request(path, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: json(body),
      })
    const signedFor = (body: unknown) => signed(secret, json(body))
    const event = { 'x-github-event': 'pull_request', 'x-github-delivery': id(1) }

    const body = pull('opened')
    const sent = await post('/webhooks/github/team', body, {
      ...event,
      'x-hub-signature-256': signedFor(body),
    })
    expect(sent.status).toBe(200)
    expect(sent.headers.get('x-request-id')).toMatch(/^[\w.-]+$/)
    expect(await sent.json()).toMatchObject({ result: { duplicate: false, applied: true } })
    // Again: answered as the first was, so that the system stops sending it.
    const again = await post('/webhooks/github/team', body, {
      ...event,
      'x-hub-signature-256': signedFor(body),
    })
    expect(again.status).toBe(200)
    expect(await again.json()).toEqual({ result: { duplicate: true, delivery_id: id(1) } })
    // The request's own id is given back to it.
    const own = await post('/webhooks/github/team', body, { 'x-request-id': 'req-7f3a' })
    expect(own.headers.get('x-request-id')).toBe('req-7f3a')

    const unsigned = await post('/webhooks/github/team', pull('synchronize'), event)
    expect(unsigned.status).toBe(401)
    expect(await unsigned.json()).toEqual(envelope('unauthorized', { signature: 'unverified' }))
    const unnamed = await post('/webhooks/github/team', pull('synchronize'), {
      'x-github-event': 'pull_request',
      'x-hub-signature-256': signedFor(pull('synchronize')),
    })
    expect(unnamed.status).toBe(400)
    expect(await unnamed.json()).toEqual(envelope('invalid_params', { delivery_id: 'required' }))
    // A system the platform does not read, and a Space that registered nothing: both are not there.
    expect((await post('/webhooks/bitbucket/team', {}, {})).status).toBe(404)
    const nowhere = await post('/webhooks/github/nowhere', pull('opened'), {
      ...event,
      'x-hub-signature-256': signedFor(pull('opened')),
    })
    expect(nowhere.status).toBe(404)
    expect(await nowhere.json()).toEqual(envelope('not_found'))
    // What the platform did not raise itself is not said as it was thrown.
    const broken = webhookRoutes({
      receive: async () => {
        throw new Error('pg: password=hunter2')
      },
    })
    const failed = await broken.request('/webhooks/github/team', { method: 'POST', body: '{}' })
    expect(failed.status).toBe(500)
    expect(await failed.json()).toEqual(envelope('internal_error'))
  })

  it('answer the cards of several objects, for whoever is signed in and as they may see them', async () => {
    const build = (signedIn: boolean) => {
      const app = new Hono()
      app.route(
        '/',
        objectRoutes({
          modules: h.kernel.modules,
          graph: h.kernel.graph,
          access: h.kernel.access,
          authenticate: async () => {
            if (!signedIn) throw new PlatformError('unauthorized')
            return actor(OUTSIDER)
          },
        }),
      )
      return app
    }
    const ask = (app: Hono, body: string) =>
      app.request('/objects/resolve-cards', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
      })
    // A host answers for a request that is not signed in.
    const anonymous = await ask(build(false), JSON.stringify({ uris: [ITEM_URI()] }))
    expect(anonymous.status).toBe(401)
    expect(await anonymous.json()).toEqual(envelope('unauthorized'))

    const app = build(true)
    const cards = await ask(
      app,
      JSON.stringify({ uris: [`${ITEM_URI()}?via=team-a.com`, 'not an address'] }),
    )
    expect(cards.status).toBe(200)
    // For someone outside the Space, a card says only that it may not be seen.
    expect(await cards.json()).toMatchObject({
      cards: [
        { object_uri: ITEM_URI(), state: 'forbidden' },
        { object_uri: 'not an address', state: 'not_found' },
      ],
    })
    // Asked for wrongly: not a list, nothing, something else than an address, or too many.
    for (const [body, details] of [
      [{}, { uris: 'not_a_list' }],
      [{ uris: [] }, { uris: 'empty' }],
      [{ uris: [42] }, { 'uris.0': 'not_an_object_uri' }],
      [{ uris: ['x'.repeat(513)] }, { 'uris.0': 'not_an_object_uri' }],
      [{ uris: Array.from({ length: 101 }, () => ITEM_URI()) }, { uris: 'too_many' }],
    ] as const) {
      const wrong = await ask(app, JSON.stringify(body))
      expect(wrong.status).toBe(400)
      expect(await wrong.json()).toEqual(envelope('invalid_params', details))
    }
    expect((await ask(app, '[1]')).status).toBe(400)
  })

  it('answer the references around an object to whoever may see it, and to nobody else', async () => {
    // A second item that names the first.
    const other = await h.modules.work.items.create(actor(ADMIN), {
      project_id: project.project_id,
      title: 'Follows on',
      markdown: 'Follows on from #CORE-1.',
    })
    const route = (who: ReturnType<typeof actor>) => {
      const app = new Hono()
      app.route(
        '/',
        objectRoutes({
          modules: h.kernel.modules,
          graph: h.kernel.graph,
          access: h.kernel.access,
          authenticate: async () => who,
        }),
      )
      return app
    }
    const graph = (who: ReturnType<typeof actor>, uri: string) =>
      route(who).request(`/objects/graph?uri=${encodeURIComponent(uri)}`)

    // A passage of the item, on a share link: the references of the item itself.
    const seen = await graph(actor(OTHER), `${ITEM_URI()}#blk_0002?via=team-a.com`)
    expect(seen.status).toBe(200)
    expect(await seen.json()).toMatchObject({
      uri: ITEM_URI(),
      edges: [
        {
          direction: 'in',
          relation: 'mentions',
          other_uri: objectUri('work', SPACE, other.item_id),
          context_snippet: expect.stringContaining('CORE-1'),
        },
      ],
    })
    // Someone outside the Space is told that they may not, and nothing about the object.
    const denied = await graph(actor(OUTSIDER), ITEM_URI())
    expect(denied.status).toBe(403)
    expect(await denied.json()).toEqual(envelope('permission_denied', { action: 'view' }))
    // An address that is no object: of another scheme, of another kind, empty, or broken.
    for (const uri of [
      'https://team-a.com/doc/1',
      `space:${SPACE}`,
      '',
      'obj:work:team:wrk_bad#anchor',
    ])
      expect((await graph(actor(OTHER), uri)).status, uri).toBe(400)
    expect((await graph(actor(OTHER), ITEM_URI())).headers.get('x-request-id')).toMatch(/^[\w.-]+$/)
  })
})
