import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  DebugTasksResponseSchema,
  DesktopMessageAckResponseSchema,
  FullStatusResponseSchema,
  MessageQueuedResponseSchema,
  OpenAIErrorResponseSchema,
  OpenAIModelsListResponseSchema,
  PublicStatusResponseSchema,
} from '@coworker/contracts'
import {
  startConformanceServer,
  type ConformanceServerHandle,
  type ConformanceTarget,
} from '../src/harness.js'

const target = (process.env['CONFORMANCE_TARGET'] ?? 'ts') as ConformanceTarget
const TEST_TOKEN = 'cwct_v1_conformance_secret_token_for_blackbox_testing_only'

describe(`HTTP API Conformance [${target}] — open (no communication token)`, () => {
  let srv: ConformanceServerHandle

  beforeAll(async () => {
    srv = await startConformanceServer({ target })
  })

  afterAll(async () => {
    await srv?.stop()
  })

  it('GET /status returns full status payload without token', async () => {
    const res = await fetch(`${srv.baseUrl}/status`)
    expect(res.status).toBe(200)
    const body = FullStatusResponseSchema.parse(await res.json())
    expect(body.is_running).toBe(true)
    expect(body.setup_mode).toBe(false)
    expect(body.provider).toBe('mock')
    expect(body.model).toBe('mock-model')
  })

  it('POST /messages queues a standard REST message', async () => {
    const res = await fetch(`${srv.baseUrl}/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sender_id: 'alice',
        content: 'hello coworker',
        conversation_id: 'conv-1',
      }),
    })
    expect(res.status).toBe(200)
    const body = MessageQueuedResponseSchema.parse(await res.json())
    expect(body).toEqual({
      status: 'queued',
      sender_id: 'alice',
      conversation_id: 'conv-1',
    })
  })

  it('GET /model_config & POST /switch_model obey contract', async () => {
    const before = await fetch(`${srv.baseUrl}/model_config`)
    expect(before.status).toBe(200)
    const cfg = (await before.json()) as Record<string, unknown>
    expect(cfg['override_path']).toBeTypeOf('string')
    expect(cfg['persisted']).toBeTypeOf('boolean')

    const switched = await fetch(`${srv.baseUrl}/switch_model`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ provider: 'mock', model_id: 'mock-model-v2' }),
    })
    expect(switched.status).toBe(200)
    expect(await switched.json()).toEqual({
      status: 'switched',
      provider: 'mock',
      model_id: 'mock-model-v2',
    })

    const bad = await fetch(`${srv.baseUrl}/switch_model`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ provider: 'nonexistent', model_id: 'x' }),
    })
    expect(bad.status).toBe(400)
  })

  it('GET /api/debug/tasks returns task snapshot shape', async () => {
    const res = await fetch(`${srv.baseUrl}/api/debug/tasks`)
    expect(res.status).toBe(200)
    const body = DebugTasksResponseSchema.parse(await res.json())
    expect(body.total).toBeGreaterThanOrEqual(0)
  })
})

describe(`HTTP API Conformance [${target}] — protected (explicit communication token)`, () => {
  let srv: ConformanceServerHandle

  beforeAll(async () => {
    srv = await startConformanceServer({ target, communicationToken: TEST_TOKEN })
  })

  afterAll(async () => {
    await srv?.stop()
  })

  it('GET /status degrades to public status when unauthenticated and returns full when authenticated', async () => {
    const pub = await fetch(`${srv.baseUrl}/status`)
    expect(pub.status).toBe(200)
    const pubBody = PublicStatusResponseSchema.parse(await pub.json())
    expect(pubBody.communication_token_configured).toBe(true)
    expect(pubBody.authenticated).toBe(false)
    expect((pubBody as Record<string, unknown>)['providers']).toBeUndefined()

    const authed = await fetch(`${srv.baseUrl}/status`, {
      headers: { authorization: `Bearer ${TEST_TOKEN}` },
    })
    expect(authed.status).toBe(200)
    const authedBody = FullStatusResponseSchema.parse(await authed.json())
    expect(authedBody.communication_token_configured).toBe(true)
    expect(authedBody.authenticated).toBe(true)
  })

  it('GET /profile rejects missing token with 401', async () => {
    const res = await fetch(`${srv.baseUrl}/profile`)
    expect(res.status).toBe(401)
  })

  it('GET /v1/models enforces Bearer auth and returns coworker model list', async () => {
    const unauth = await fetch(`${srv.baseUrl}/v1/models`)
    expect(unauth.status).toBe(401)
    const errBody = OpenAIErrorResponseSchema.parse(await unauth.json())
    expect(errBody.error.code).toBe('invalid_api_key')

    const authed = await fetch(`${srv.baseUrl}/v1/models`, {
      headers: { authorization: `Bearer ${TEST_TOKEN}` },
    })
    expect(authed.status).toBe(200)
    const models = OpenAIModelsListResponseSchema.parse(await authed.json())
    expect(models.object).toBe('list')
    expect(models.data[0]?.id).toBe('coworker')
  })

  it('POST /messages enforces auth, Desktop v1 validation, and idempotent message_id dedup', async () => {
    const unauth = await fetch(`${srv.baseUrl}/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sender_id: 'alice', content: 'hi' }),
    })
    expect(unauth.status).toBe(401)

    // Outdated workbench protocol version (v1) -> 422
    const badProto = await fetch(`${srv.baseUrl}/messages`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${TEST_TOKEN}`,
      },
      body: JSON.stringify({
        sender_id: 'coworker-dsh:client-1',
        protocol_version: 1,
        message_id: 'msg-bad',
        type: 'desktop.chat',
        payload: { text: 'hello' },
      }),
    })
    expect(badProto.status).toBe(422)

    // Valid workbench v2 message -> accepted, duplicate: false
    const desktopBody = JSON.stringify({
      sender_id: 'coworker-dsh:client-1',
      protocol_version: 2,
      message_id: 'msg-dedup-1',
      type: 'desktop.chat',
      payload: { text: 'hello' },
    })
    const first = await fetch(`${srv.baseUrl}/messages`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${TEST_TOKEN}`,
      },
      body: desktopBody,
    })
    expect(first.status).toBe(200)
    expect(DesktopMessageAckResponseSchema.parse(await first.json())).toEqual({
      message_id: 'msg-dedup-1',
      accepted: true,
      duplicate: false,
    })

    // Replayed desktop message_id -> accepted, duplicate: true
    const second = await fetch(`${srv.baseUrl}/messages`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${TEST_TOKEN}`,
      },
      body: desktopBody,
    })
    expect(second.status).toBe(200)
    expect(DesktopMessageAckResponseSchema.parse(await second.json())).toEqual({
      message_id: 'msg-dedup-1',
      accepted: true,
      duplicate: true,
    })
  })
})
