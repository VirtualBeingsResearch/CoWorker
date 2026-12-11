import { describe, expect, it } from 'vitest'
import { Hono } from 'hono'
import {
  PLATFORM_ERROR_STATUS,
  PlatformError,
  X_REQUEST_ID,
  errorEnvelope,
  errorStatus,
  isPlatformError,
  newRequestId,
} from '../src/errors.js'
import { platformOnError, readJsonBody, requestIdMiddleware } from '../src/http.js'
import { catalogKeys, withLocale } from '@coworker/i18n'

describe('platform error contract', () => {
  it('gives every error code its HTTP status', () => {
    expect(new PlatformError('auth_token_expired').status).toBe(401)
    expect(new PlatformError('permission_denied', { params: { action: 'edit' } }).status).toBe(403)
    expect(new PlatformError('block_or_version_conflict').status).toBe(409)
    expect(new PlatformError('space_route_unknown').status).toBe(404)
    expect(new PlatformError('ssrf_target_blocked').status).toBe(400)
    expect(new PlatformError('payload_too_large').status).toBe(413)
    expect(new PlatformError('rate_limited').status).toBe(429)
  })

  it('has a message in both catalogs for every code, rendered without a leftover placeholder', () => {
    for (const locale of ['zh-CN', 'en'] as const) {
      const keys = catalogKeys(locale)
      for (const code of Object.keys(PLATFORM_ERROR_STATUS)) {
        expect(keys, `${locale} ${code}`).toContain(`platform.error.${code}`)
        // `permission_denied` is the one message that names the missing action.
        const params = code === 'permission_denied' ? { action: 'edit' } : {}
        const message = withLocale(
          locale,
          () => new PlatformError(code as keyof typeof PLATFORM_ERROR_STATUS, { params }).message,
        )
        expect(message, `${locale} ${code}`).not.toContain('{{')
        expect(message, `${locale} ${code}`).not.toBe(`platform.error.${code}`)
      }
    }
    // A code that names a parameter is the same parameter in every language.
    const denied = () => new PlatformError('permission_denied', { params: { action: 'edit' } })
    expect(withLocale('zh-CN', () => denied().message)).toBe(
      '当前账号缺少执行此操作所需的 edit 权限。',
    )
    expect(withLocale('en', () => denied().message)).toBe(
      'This account is missing the edit permission this action needs.',
    )
  })

  it('names the missing action and nothing about the object when it refuses', () => {
    const denied = PlatformError.denied('approve')
    expect(denied.code).toBe('permission_denied')
    expect(denied.details).toEqual({ action: 'approve' })
    // The refusal reads the same whether or not the object is there.
    expect(errorEnvelope(denied)).toEqual({
      error: { code: 'permission_denied', message: denied.message, details: { action: 'approve' } },
    })
  })

  it('folds an envelope from any failure without leaking one it did not raise', () => {
    expect(errorEnvelope(new Error('password=hunter2 ECONNREFUSED 10.0.0.5'))).toEqual({
      error: { code: 'internal_error', message: '服务暂时出现内部错误，请稍后重试。' },
    })
    expect(errorStatus(new TypeError('x'))).toBe(500)
    expect(isPlatformError(new TypeError('x'))).toBe(false)
    expect(newRequestId()).not.toBe(newRequestId())
  })

  const app = () => {
    const app = new Hono()
    app.use('*', requestIdMiddleware())
    app.onError(
      platformOnError((error) => {
        reported.push(error)
      }),
    )
    app.get('/platform/v1/fail', () => {
      throw new PlatformError('space_host_mismatch', { details: { new_host: 'team-b.com' } })
    })
    app.get('/platform/v1/crash', () => {
      throw new Error('select * from oauth_refresh_tokens')
    })
    app.post('/platform/v1/body', async (c) => c.json(await readJsonBody(c)))
    return app
  }
  const reported: unknown[] = []

  it('answers every route in the envelope, with a request id, on a single port contract', async () => {
    const response = await app().request('/platform/v1/fail')
    expect(response.status).toBe(409)
    expect(response.headers.get(X_REQUEST_ID)).toMatch(/^[\da-f-]{36}$/)
    expect(await response.json()).toEqual({
      error: {
        code: 'space_host_mismatch',
        message: '这个空间已由其他宿主托管，请按返回的迁移证明重新访问。',
        details: { new_host: 'team-b.com' },
      },
    })

    const crashed = await app().request('/platform/v1/crash')
    expect(crashed.status).toBe(500)
    expect(await crashed.text()).not.toContain('oauth_refresh_tokens')
    expect(reported).toHaveLength(1)
  })

  it('echoes the request id a caller sent, and replaces one it could not use', async () => {
    const mine = 'req-7f3a'
    const sent = (value: string) =>
      app().request('/platform/v1/fail', { headers: { [X_REQUEST_ID]: value } })
    expect((await sent(mine)).headers.get(X_REQUEST_ID)).toBe(mine)
    // Far longer than any id: it cannot be echoed into a response header.
    expect((await sent('x'.repeat(5_000))).headers.get(X_REQUEST_ID)).toMatch(/^[\da-f-]{36}$/)
  })

  it('reads one JSON object and rejects anything else as invalid_params', async () => {
    const post = (body: string) =>
      app().request('/platform/v1/body', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
      })
    expect(await (await post('{"a":1}')).json()).toEqual({ a: 1 })
    for (const body of ['[1,2]', '"text"', 'null', 'not json']) {
      const response = await post(body)
      expect(response.status).toBe(400)
      expect(await response.json()).toMatchObject({ error: { code: 'invalid_params' } })
    }
  })
})
