import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { DesktopReleaseStore } from '../src/desktopUpdates.js'
import {
  desktopUpdateAssetBaseUrl,
  desktopUpdateAssetUrl,
  relayPublicBaseUrl,
} from '../src/requestUrls.js'
import { createHarness, mountApp } from './helpers/runtimeHarness.js'

const INSTANCE = 'cw_abcdefgh'
const RELAY_BASE = `https://relay.example.test:8443/i/${INSTANCE}`
const TARGET = `/api/desktop-updates/darwin/x86_64/0.3.6`

/** The header set `@coworker/core` RelayClient attaches when it dispatches a tunnelled request. */
const relayHeaders = (overrides: Record<string, string> = {}): Record<string, string> => ({
  'x-coworker-relay': 'v1',
  'x-coworker-relay-instance': INSTANCE,
  'x-coworker-relay-request-id': '5b0e9c1e-6f4a-4a52-9c3a-2f0d7f3f1a11',
  'x-coworker-relay-original-url': `${RELAY_BASE}${TARGET}`,
  'x-coworker-relay-original-target': `/i/${INSTANCE}${TARGET}`,
  forwarded: 'for="203.0.113.9";proto=https;host=relay.example.test:8443',
  ...overrides,
})

const getter =
  (headers: Record<string, string>) =>
  (name: string): string | undefined =>
    headers[name.toLowerCase()]

describe('Relay public base resolution', () => {
  it('rebuilds the Relay instance base from the headers the Relay client attaches', () => {
    expect(relayPublicBaseUrl(getter(relayHeaders()))).toBe(RELAY_BASE)
    expect(
      desktopUpdateAssetUrl(
        'http://127.0.0.1' + TARGET,
        getter(relayHeaders()),
        '0.4.0',
        'a b.tar.gz',
      ),
    ).toBe(`${RELAY_BASE}/api/desktop-updates/assets/0.4.0/a%20b.tar.gz`)
  })

  it('ignores Relay-looking headers that are absent or inconsistent', () => {
    // Not relayed at all.
    expect(relayPublicBaseUrl(getter({}))).toBeNull()
    expect(relayPublicBaseUrl(getter({ forwarded: 'proto=https;host=evil.test' }))).toBeNull()
    // Relay marker without the matching instance facts.
    expect(relayPublicBaseUrl(getter(relayHeaders({ 'x-coworker-relay-instance': '' })))).toBeNull()
    expect(
      relayPublicBaseUrl(
        getter(relayHeaders({ 'x-coworker-relay-original-target': `/i/cw_other${TARGET}` })),
      ),
    ).toBeNull()
    // An original URL outside the instance prefix is ignored; the origin then comes
    // from Forwarded, so it can still not be steered to another host.
    expect(
      relayPublicBaseUrl(
        getter(
          relayHeaders({
            'x-coworker-relay-original-url': `https://evil.test/i/cw_other${TARGET}`,
          }),
        ),
      ),
    ).toBe(RELAY_BASE)
    for (const original of ['not a url', 'javascript:alert(1)', '']) {
      expect(
        relayPublicBaseUrl(getter(relayHeaders({ 'x-coworker-relay-original-url': original }))),
        original,
      ).toBe(RELAY_BASE)
    }
    // Without any origin the Relay base cannot be rebuilt.
    const {
      forwarded: _forwarded,
      'x-coworker-relay-original-url': _original,
      ...bare
    } = relayHeaders()
    expect(relayPublicBaseUrl(getter(bare))).toBeNull()
    expect(
      relayPublicBaseUrl(
        getter(
          relayHeaders({
            forwarded: 'for="203.0.113.9"',
            'x-coworker-relay-original-url': '',
          }),
        ),
      ),
    ).toBeNull()
  })

  it('falls back to the request base URL for direct and reverse-proxied requests', () => {
    expect(desktopUpdateAssetBaseUrl(`http://127.0.0.1${TARGET}`, getter({}))).toBe(
      'http://127.0.0.1',
    )
    expect(
      desktopUpdateAssetBaseUrl(
        `http://127.0.0.1${TARGET}`,
        getter({ 'x-forwarded-proto': 'https', 'x-forwarded-host': 'updates.example.test' }),
      ),
    ).toBe('https://updates.example.test')
  })
})

describe('Desktop update asset URLs through Relay', () => {
  const cleanups: Array<() => Promise<void>> = []
  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()?.()
  })

  it('hands a Relay-connected Desktop an asset URL inside the Relay base', async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'coworker-desktop-asset-'))
    cleanups.push(async () => rmSync(tmp, { recursive: true, force: true }))
    const store = new DesktopReleaseStore(path.join(tmp, 'desktop_updates'))
    await store.createRelease('0.4.0', { notes: 'relay fix' })
    const filename = 'CoWorker.Desktop_0.4.0_x64-setup.exe'
    await store.uploadAsset('0.4.0', {
      platform: 'darwin-x86_64',
      signature: 'minisign-signature-payload',
      kind: 'updater',
      filename,
      content: new TextEncoder().encode('MZ-installer'),
    })
    await store.publishRelease('0.4.0', ['darwin-x86_64'])

    const harness = await createHarness()
    cleanups.push(() => harness.close())
    const app = mountApp(harness, { desktopReleaseStore: store })

    // The Relay client dispatches tunnelled requests on loopback.
    const loopback = `http://127.0.0.1${TARGET}`
    const direct = (await (await app.request(loopback)).json()) as { url: string }
    expect(direct.url).toBe(`http://127.0.0.1/api/desktop-updates/assets/0.4.0/${filename}`)

    const relayed = (await (await app.request(loopback, { headers: relayHeaders() })).json()) as {
      version: string
      url: string
      signature: string
    }
    expect(relayed.version).toBe('0.4.0')
    expect(relayed.url).toBe(`${RELAY_BASE}/api/desktop-updates/assets/0.4.0/${filename}`)
    expect(relayed.signature).toBe('minisign-signature-payload')

    // Forged Relay headers that do not agree with each other are not honoured.
    const forged = (await (
      await app.request(loopback, {
        headers: relayHeaders({ 'x-coworker-relay-original-target': `/i/cw_forged${TARGET}` }),
      })
    ).json()) as { url: string }
    expect(forged.url).toBe(`http://127.0.0.1/api/desktop-updates/assets/0.4.0/${filename}`)
  })
})
