import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { loadConfig } from '@coworker/core'
import { persistExtraCommunicationTokens } from '../src/index.js'

describe('openai:control token persistence', () => {
  const dirs: string[] = []

  afterEach(() => {
    while (dirs.length > 0) {
      const dir = dirs.pop()
      if (dir) rmSync(dir, { recursive: true, force: true })
    }
  })

  it('stores issued tokens in the admin configuration without disturbing other overrides', () => {
    const dataDir = mkdtempSync(path.join(os.tmpdir(), 'coworker-token-wiring-'))
    dirs.push(dataDir)
    const configFile = path.join(dataDir, 'admin_config.json')
    writeFileSync(
      configFile,
      JSON.stringify({
        api: { port: 9000, communication_tokens: { old: 'old-secret' } },
        memory: { backend: 'file' },
      }),
      'utf8',
    )
    const config = loadConfig({ COWORKER_DATA_DIR: dataDir, ADMIN__CONFIG_FILE: configFile })

    persistExtraCommunicationTokens(config, { old: 'rotated-secret', demo: 'demo-token' })

    expect(JSON.parse(readFileSync(configFile, 'utf8'))).toEqual({
      api: { port: 9000, communication_tokens: { old: 'rotated-secret', demo: 'demo-token' } },
      memory: { backend: 'file' },
    })
  })

  it('creates the configuration file when none exists yet', () => {
    const dataDir = mkdtempSync(path.join(os.tmpdir(), 'coworker-token-wiring-'))
    dirs.push(dataDir)
    const config = loadConfig({ COWORKER_DATA_DIR: dataDir })

    persistExtraCommunicationTokens(config, {})

    expect(existsSync(config.admin.configFile)).toBe(true)
    expect(JSON.parse(readFileSync(config.admin.configFile, 'utf8'))).toEqual({
      api: { communication_tokens: {} },
    })
  })
})
