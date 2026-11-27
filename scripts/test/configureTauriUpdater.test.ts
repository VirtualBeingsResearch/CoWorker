import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_ENDPOINT,
  PLACEHOLDER_PUBLIC_KEY,
  main as configureUpdaterMain,
  normalizeEndpoint,
} from '../configure_tauri_updater.js'

const tempDirs: string[] = []
afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('scripts/configure_tauri_updater.ts', () => {
  it('normalizes base URLs, full placeholder endpoints, and partial endpoints', () => {
    expect(normalizeEndpoint('https://coworker.example.com/')).toBe(
      'https://coworker.example.com/api/desktop-updates/{{target}}/{{arch}}/{{current_version}}',
    )

    const full =
      'https://coworker.example.com/api/desktop-updates/{{target}}/{{arch}}/{{current_version}}/'
    expect(normalizeEndpoint(full)).toBe(full.slice(0, -1))

    expect(
      normalizeEndpoint('http://updates.example.test:8000/api/desktop-updates/{{target}}/{{arch}}'),
    ).toBe(
      'http://updates.example.test:8000/api/desktop-updates/{{target}}/{{arch}}/{{current_version}}',
    )
  })

  it('rejects invalid URLs, fragments, base URL queries, and placeholder configs', () => {
    for (const bad of [
      'updates.example.test',
      'https://updates.example.test?channel=stable',
      'https://updates.example.test#frag',
    ]) {
      expect(() => normalizeEndpoint(bad)).toThrow()
    }

    const dir = mkdtempSync(path.join(os.tmpdir(), 'coworker-tauri-cfg-'))
    tempDirs.push(dir)
    const cfgPath = path.join(dir, 'tauri.conf.json')
    writeFileSync(cfgPath, '{}', 'utf8')

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    try {
      expect(() =>
        configureUpdaterMain(
          {
            TAURI_UPDATER_PUBLIC_KEY: PLACEHOLDER_PUBLIC_KEY,
            TAURI_UPDATER_ENDPOINT: DEFAULT_ENDPOINT,
          },
          cfgPath,
        ),
      ).toThrow(/placeholder values/)

      const code = configureUpdaterMain(
        {
          TAURI_UPDATER_PUBLIC_KEY: 'dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXkK',
          TAURI_UPDATER_ENDPOINT: 'https://updates.my-host.test/custom',
        },
        cfgPath,
      )
      expect(code).toBe(0)
      const written = JSON.parse(readFileSync(cfgPath, 'utf8')) as {
        plugins: { updater: { pubkey: string; endpoints: string[] } }
      }
      expect(written.plugins.updater.endpoints).toEqual([
        'https://updates.my-host.test/custom/api/desktop-updates/{{target}}/{{arch}}/{{current_version}}',
      ])
    } finally {
      logSpy.mockRestore()
    }
  })
})
