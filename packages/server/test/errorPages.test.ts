import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { HTTPException } from 'hono/http-exception'
import { createHarness, mountApp } from './helpers/runtimeHarness.js'
import { acceptsHtmlNavigation, isSpaHtmlFallbackEligible } from '../src/staticSpa.js'

const INDEX_HTML =
  '<!doctype html><html><head><title>CoWorker Test SPA</title></head><body><div id="root">CoWorker Test SPA</div><script src="/assets/app.js"></script></body></html>'

function makeWebDist(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'coworker-web-dist-'))
  mkdirSync(path.join(dir, 'assets'), { recursive: true })
  writeFileSync(path.join(dir, 'index.html'), INDEX_HTML, 'utf8')
  writeFileSync(path.join(dir, 'assets', 'app.js'), 'console.log("spa")\n', 'utf8')
  return dir
}

describe('custom 404 and global error fallbacks', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()?.()
  })

  async function createTestApp(options: { webDistDir?: string } = {}) {
    const harness = await createHarness()
    cleanups.push(() => harness.close())
    const app = mountApp(harness, options)
    return { harness, app }
  }

  it('classifies HTML navigation requests and excludes API/resource/non-GET requests', () => {
    expect(acceptsHtmlNavigation('text/html,application/xhtml+xml')).toBe(true)
    expect(acceptsHtmlNavigation('TEXT/HTML; q=0.5')).toBe(true)
    expect(acceptsHtmlNavigation('text/html;q=0')).toBe(false)
    expect(acceptsHtmlNavigation('*/*')).toBe(false)
    expect(acceptsHtmlNavigation(undefined)).toBe(false)
    expect(isSpaHtmlFallbackEligible('GET', '/admn/settings', 'text/html')).toBe(true)
    expect(isSpaHtmlFallbackEligible('HEAD', '/adminfoo', 'text/html')).toBe(true)
    expect(isSpaHtmlFallbackEligible('POST', '/admn', 'text/html')).toBe(false)
    expect(isSpaHtmlFallbackEligible('GET', '/api/unknown', 'text/html')).toBe(false)
    expect(isSpaHtmlFallbackEligible('GET', '/missing.png', 'text/html')).toBe(false)
    expect(isSpaHtmlFallbackEligible('GET', '/assets/missing.js', 'text/html')).toBe(false)
  })

  it('returns a true 404 with the SPA index for browser navigations to unknown top-level paths', async () => {
    const webDir = makeWebDist()
    cleanups.push(() => rmSync(webDir, { recursive: true, force: true }))
    const { app } = await createTestApp({ webDistDir: webDir })

    for (const pathname of ['/non-existent', '/admn/settings', '/adminfoo']) {
      const response = await app.request(pathname, {
        headers: { accept: 'text/html,application/xhtml+xml' },
      })
      expect(response.status, pathname).toBe(404)
      expect(response.headers.get('content-type'), pathname).toContain('text/html')
      expect(response.headers.get('vary'), pathname).toContain('Accept')
      expect(await response.text(), pathname).toContain('CoWorker Test SPA')
    }
  })

  it('answers HEAD navigations with 404 headers and an empty body', async () => {
    const webDir = makeWebDist()
    cleanups.push(() => rmSync(webDir, { recursive: true, force: true }))
    const { app } = await createTestApp({ webDistDir: webDir })

    const response = await app.request('/non-existent', {
      method: 'HEAD',
      headers: { accept: 'text/html' },
    })
    expect(response.status).toBe(404)
    expect(response.headers.get('content-type')).toContain('text/html')
    expect(Number(response.headers.get('content-length'))).toBe(Buffer.byteLength(INDEX_HTML))
    expect(await response.text()).toBe('')
  })

  it('keeps non-browser and non-GET unmatched requests non-HTML', async () => {
    const webDir = makeWebDist()
    cleanups.push(() => rmSync(webDir, { recursive: true, force: true }))
    const { app } = await createTestApp({ webDistDir: webDir })

    const headerVariants: Array<Record<string, string>> = [
      {},
      { accept: '*/*' },
      { accept: 'application/json' },
    ]
    for (const headers of headerVariants) {
      const response = await app.request('/non-existent', { headers })
      expect(response.status).toBe(404)
      expect(response.headers.get('content-type') ?? '').not.toContain('text/html')
    }

    const postResponse = await app.request('/non-existent', {
      method: 'POST',
      headers: { accept: 'text/html' },
    })
    expect(postResponse.status).toBe(404)
    expect(postResponse.headers.get('content-type') ?? '').not.toContain('text/html')
  })

  it('does not hijack API routes, missing static assets, or webhook 404 semantics', async () => {
    const webDir = makeWebDist()
    cleanups.push(() => rmSync(webDir, { recursive: true, force: true }))
    const { app } = await createTestApp({ webDistDir: webDir })
    const htmlAccept = { accept: 'text/html' }

    const apiResponse = await app.request('/api/does-not-exist', { headers: htmlAccept })
    expect(apiResponse.status).toBe(404)
    expect(apiResponse.headers.get('content-type')).toContain('application/json')
    expect(await apiResponse.json()).toEqual({ detail: 'Not Found' })

    for (const pathname of ['/assets/missing.js', '/missing.png', '/robots.txt']) {
      const response = await app.request(pathname, { headers: htmlAccept })
      expect(response.status, pathname).toBe(404)
      expect(response.headers.get('content-type') ?? '', pathname).not.toContain('text/html')
    }

    const webhookResponse = await app.request('/api/triggers/webhook/bad-token', {
      method: 'POST',
      headers: htmlAccept,
    })
    expect(webhookResponse.status).toBe(404)
    expect(webhookResponse.headers.get('content-type')).toContain('application/json')
    expect(await webhookResponse.json()).toEqual({ detail: 'Not Found' })
  })

  it('renders a sanitized 500 JSON response for API failures and HTML fallback for navigations', async () => {
    const webDir = makeWebDist()
    cleanups.push(() => rmSync(webDir, { recursive: true, force: true }))
    const { app } = await createTestApp({ webDistDir: webDir })
    const secretMarker = 'SECRET_STACK_MARKER_123'
    app.get('/api/boom', () => {
      throw new Error(`${secretMarker} at internal/file.ts:42`)
    })
    app.get('/boom-page', () => {
      throw new Error(`${secretMarker} at internal/file.ts:42`)
    })

    const apiResponse = await app.request('/api/boom', { headers: { accept: 'text/html' } })
    expect(apiResponse.status).toBe(500)
    expect(apiResponse.headers.get('content-type')).toContain('application/json')
    const apiBody = await apiResponse.text()
    expect(JSON.parse(apiBody)).toEqual({ detail: 'Internal Server Error' })
    expect(apiBody).not.toContain(secretMarker)
    expect(apiBody).not.toContain('internal/file.ts')

    const htmlResponse = await app.request('/boom-page', { headers: { accept: 'text/html' } })
    expect(htmlResponse.status).toBe(500)
    expect(htmlResponse.headers.get('content-type')).toContain('text/html')
    expect(htmlResponse.headers.get('cache-control')).toBe('no-store')
    expect(htmlResponse.headers.get('vary')).toContain('Accept')
    const htmlBody = await htmlResponse.text()
    expect(htmlBody).toContain('<html lang="zh-CN">')
    expect(htmlBody).toContain('刷新页面')
    expect(htmlBody).toContain('href="/"')
    expect(htmlBody).not.toContain(secretMarker)
    expect(htmlBody).not.toContain('internal/file.ts')

    const englishResponse = await app.request('/boom-page', {
      headers: { accept: 'text/html', 'accept-language': 'en-US,en;q=0.9' },
    })
    expect(englishResponse.status).toBe(500)
    const englishBody = await englishResponse.text()
    expect(englishBody).toContain('<html lang="en">')
    expect(englishBody).toContain('Refresh page')
    expect(englishBody).toContain('Back to home')
    expect(englishBody).not.toContain(secretMarker)
    expect(englishBody).not.toContain('internal/file.ts')
  })

  it('preserves HTTPException responses instead of rewriting them to 500', async () => {
    const { app } = await createTestApp()
    app.get('/api/teapot', () => {
      throw new HTTPException(418, { message: 'teapot' })
    })
    app.get('/forbidden-page', () => {
      throw new HTTPException(403, { message: 'forbidden' })
    })

    const apiResponse = await app.request('/api/teapot', { headers: { accept: 'text/html' } })
    expect(apiResponse.status).toBe(418)

    const htmlResponse = await app.request('/forbidden-page', {
      headers: { accept: 'text/html' },
    })
    expect(htmlResponse.status).toBe(403)
  })

  it('falls back gracefully to plain 404 when no SPA index is available', async () => {
    const emptyDir = mkdtempSync(path.join(os.tmpdir(), 'coworker-empty-web-'))
    cleanups.push(() => rmSync(emptyDir, { recursive: true, force: true }))
    const previous = process.env['COWORKER_WEB_DIR']
    process.env['COWORKER_WEB_DIR'] = emptyDir
    let app: Awaited<ReturnType<typeof createTestApp>>['app']
    try {
      ;({ app } = await createTestApp())
    } finally {
      if (previous === undefined) delete process.env['COWORKER_WEB_DIR']
      else process.env['COWORKER_WEB_DIR'] = previous
    }

    const response = await app.request('/non-existent', { headers: { accept: 'text/html' } })
    expect(response.status).toBe(404)
    expect(response.headers.get('content-type') ?? '').not.toContain('text/html')
  })
})
