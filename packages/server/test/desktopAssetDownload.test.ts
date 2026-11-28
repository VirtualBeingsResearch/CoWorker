import { mkdtempSync, rmSync, statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  DesktopReleaseStore,
  DesktopUpdateSyncService,
  buildRuntimeSpec,
} from '../src/desktopUpdates.js'
import { desktopAssetMediaType, parseByteRange } from '../src/desktopAssetResponse.js'
import { createHarness, mountApp } from './helpers/runtimeHarness.js'

const VERSION = '0.4.0'
const EXE_NAME = 'CoWorker.Desktop_0.4.0_x64-setup.exe'
const DMG_NAME = 'CoWorker.Desktop_0.4.0_aarch64.dmg'

function assetBytes(length: number): Uint8Array {
  const bytes = new Uint8Array(length)
  for (let i = 0; i < length; i += 1) bytes[i] = (i * 7 + 3) % 256
  return bytes
}

describe('desktop asset media type and byte ranges', () => {
  it('guesses the media type from the file name and falls back to plain text', () => {
    expect(desktopAssetMediaType(EXE_NAME)).toBe('application/vnd.microsoft.portable-executable')
    expect(desktopAssetMediaType(DMG_NAME)).toBe('application/x-apple-diskimage')
    expect(desktopAssetMediaType('CoWorker.Desktop_0.4.0.tar.gz')).toBe('application/gzip')
    expect(desktopAssetMediaType('UPPER.APPIMAGE')).toBe('application/vnd.appimage')
    expect(desktopAssetMediaType(`${EXE_NAME}.sig`)).toBe('text/plain')
    expect(desktopAssetMediaType('release-without-extension')).toBe('text/plain')
  })

  it('parses single byte ranges and rejects what cannot be served', () => {
    expect(parseByteRange('bytes=0-3', 10)).toEqual({ kind: 'range', start: 0, end: 3 })
    expect(parseByteRange('bytes=5-', 10)).toEqual({ kind: 'range', start: 5, end: 9 })
    expect(parseByteRange('bytes=-4', 10)).toEqual({ kind: 'range', start: 6, end: 9 })
    // Clamped to the file.
    expect(parseByteRange('bytes=0-999999', 10)).toEqual({ kind: 'range', start: 0, end: 9 })
    expect(parseByteRange('bytes=-40', 10)).toEqual({ kind: 'range', start: 0, end: 9 })
    // Unsatisfiable.
    expect(parseByteRange('bytes=10-', 10)).toEqual({ kind: 'unsatisfiable' })
    expect(parseByteRange('bytes=6-2', 10)).toEqual({ kind: 'unsatisfiable' })
    expect(parseByteRange('bytes=-0', 10)).toEqual({ kind: 'unsatisfiable' })
    expect(parseByteRange('bytes=abc', 10)).toEqual({ kind: 'unsatisfiable' })
    expect(parseByteRange('bytes=-', 10)).toEqual({ kind: 'unsatisfiable' })
    // Not a single bytes range: the whole file is served instead.
    expect(parseByteRange('bytes=0-1,4-5', 10)).toEqual({ kind: 'ignore' })
    expect(parseByteRange('items=0-1', 10)).toEqual({ kind: 'ignore' })
  })
})

describe('GET /api/desktop-updates/assets/{version}/{filename}', () => {
  const cleanups: Array<() => Promise<void>> = []
  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()?.()
  })

  const EXE = assetBytes(64 * 1024)
  const DMG = assetBytes(300)

  async function boot() {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'coworker-asset-download-'))
    cleanups.push(async () => rmSync(tmp, { recursive: true, force: true }))
    const store = new DesktopReleaseStore(path.join(tmp, 'desktop_updates'))
    await store.createRelease(VERSION, { notes: 'asset headers' })
    await store.uploadAsset(VERSION, {
      platform: 'darwin-x86_64',
      signature: 'minisign-signature-payload',
      kind: 'updater',
      filename: EXE_NAME,
      content: EXE,
    })
    await store.publishRelease(VERSION, ['darwin-x86_64'])
    const harness = await createHarness({ adminToken: 'adm-tok' })
    cleanups.push(() => harness.close())
    const sync = new DesktopUpdateSyncService(
      store,
      buildRuntimeSpec({
        dir: path.join(tmp, 'desktop_updates'),
        admin_token: '',
        feed_token: '',
        sync_sources: [],
        sync_active_source: null,
        sync_interval_seconds: 3600,
        sync_on_start: false,
        sync_max_asset_bytes: 1024 * 1024,
        sync_max_run_bytes: 2 * 1024 * 1024,
      }),
    )
    cleanups.push(() => sync.stop())
    const app = mountApp(harness, { desktopReleaseStore: store, desktopUpdateSync: sync })
    const url = `/api/desktop-updates/assets/${VERSION}/${encodeURIComponent(EXE_NAME)}`
    return { app, url, store }
  }

  it('serves the media type, ETag, and Last-Modified of the file for GET and HEAD', async () => {
    const { app, url, store } = await boot()
    const onDisk = store.assetPath(VERSION, EXE_NAME)
    const stats = statSync(onDisk)

    const res = await app.request(url)
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('application/vnd.microsoft.portable-executable')
    expect(res.headers.get('content-length')).toBe(String(EXE.byteLength))
    expect(res.headers.get('etag')).toMatch(/^"[0-9a-f]{32}"$/)
    expect(res.headers.get('last-modified')).toBe(new Date(Math.floor(stats.mtimeMs)).toUTCString())
    expect(res.headers.get('accept-ranges')).toBe('bytes')
    expect(res.headers.get('x-content-type-options')).toBe('nosniff')
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(EXE)

    // The validator is stable for an unchanged file and changes with the file.
    const again = await app.request(url)
    expect(again.headers.get('etag')).toBe(res.headers.get('etag'))
    void again.body?.cancel()

    const head = await app.request(url, { method: 'HEAD' })
    expect(head.status).toBe(200)
    expect(await head.text()).toBe('')
    expect(head.headers.get('etag')).toBe(res.headers.get('etag'))
    expect(head.headers.get('content-length')).toBe(String(EXE.byteLength))
  })

  it('answers a byte range with 206 and an unsatisfiable one with 416', async () => {
    const { app, url } = await boot()
    const full = await app.request(url)
    const etag = full.headers.get('etag')!
    await full.body?.cancel()
    const total = EXE.byteLength

    const first = await app.request(url, { headers: { range: 'bytes=0-3' } })
    expect(first.status).toBe(206)
    expect(first.headers.get('content-range')).toBe(`bytes 0-3/${total}`)
    expect(first.headers.get('content-length')).toBe('4')
    expect(new Uint8Array(await first.arrayBuffer())).toEqual(EXE.slice(0, 4))

    const openEnded = await app.request(url, { headers: { range: `bytes=${total - 5}-` } })
    expect(openEnded.status).toBe(206)
    expect(openEnded.headers.get('content-range')).toBe(`bytes ${total - 5}-${total - 1}/${total}`)
    expect(new Uint8Array(await openEnded.arrayBuffer())).toEqual(EXE.slice(total - 5))

    const suffix = await app.request(url, { headers: { range: 'bytes=-4' } })
    expect(suffix.status).toBe(206)
    expect(new Uint8Array(await suffix.arrayBuffer())).toEqual(EXE.slice(total - 4))

    // An end offset past the file is clamped rather than rejected.
    const clamped = await app.request(url, { headers: { range: `bytes=${total - 2}-99999999` } })
    expect(clamped.status).toBe(206)
    expect(clamped.headers.get('content-range')).toBe(`bytes ${total - 2}-${total - 1}/${total}`)

    const beyond = await app.request(url, { headers: { range: `bytes=${total}-` } })
    expect(beyond.status).toBe(416)
    expect(beyond.headers.get('content-range')).toBe(`bytes */${total}`)
    expect(await beyond.text()).toBe('')

    const malformed = await app.request(url, { headers: { range: 'bytes=abc' } })
    expect(malformed.status).toBe(416)

    // Several ranges or another unit are not served piecemeal: the whole file is sent.
    for (const range of [`bytes=0-1,4-5`, 'items=0-1']) {
      const whole = await app.request(url, { headers: { range } })
      expect(whole.status, range).toBe(200)
      expect(whole.headers.get('content-range'), range).toBeNull()
      expect(whole.headers.get('content-length'), range).toBe(String(total))
      await whole.body?.cancel()
    }

    // `If-Range` applies the range only while it names the current file.
    const current = await app.request(url, {
      headers: { range: 'bytes=0-3', 'if-range': etag },
    })
    expect(current.status).toBe(206)
    await current.body?.cancel()
    const byDate = await app.request(url, {
      headers: { range: 'bytes=0-3', 'if-range': full.headers.get('last-modified')! },
    })
    expect(byDate.status).toBe(206)
    await byDate.body?.cancel()
    const stale = await app.request(url, {
      headers: { range: 'bytes=0-3', 'if-range': '"00000000000000000000000000000000"' },
    })
    expect(stale.status).toBe(200)
    expect(stale.headers.get('content-length')).toBe(String(total))
    await stale.body?.cancel()

    const partialHead = await app.request(url, {
      method: 'HEAD',
      headers: { range: 'bytes=0-3' },
    })
    expect(partialHead.status).toBe(206)
    expect(partialHead.headers.get('content-length')).toBe('4')
    expect(await partialHead.text()).toBe('')
  })

  it('uses the media type of other asset kinds', async () => {
    const { app, store } = await boot()
    const dmgUrl = `/api/desktop-updates/assets/${VERSION}/${encodeURIComponent(DMG_NAME)}`
    expect((await app.request(dmgUrl)).status).toBe(404)
    await store.uploadAsset(VERSION, {
      platform: 'darwin-aarch64',
      signature: '',
      kind: 'installer',
      filename: DMG_NAME,
      content: DMG,
    })
    const dmg = await app.request(dmgUrl)
    expect(dmg.status).toBe(200)
    expect(dmg.headers.get('content-type')).toBe('application/x-apple-diskimage')
    expect(dmg.headers.get('content-length')).toBe(String(DMG.byteLength))
    expect(new Uint8Array(await dmg.arrayBuffer())).toEqual(DMG)
  })
})
