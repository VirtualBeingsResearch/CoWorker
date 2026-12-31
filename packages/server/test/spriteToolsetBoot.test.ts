import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  flushLogging,
  loadConfig,
  resetLogging,
  SPRITE_FORBIDDEN_TOOLS,
  type ToolRegistry,
} from '@coworker/core'
import { createRuntimeFromConfig } from '../src/index.js'

function definedToolNames(tools: ToolRegistry): Set<string> {
  return new Set(
    [
      ...tools.definitions({ modelHasVision: true }),
      ...tools.definitions({ modelHasVision: false }),
    ].map((definition) => definition.name),
  )
}

describe('sprite toolset at startup', () => {
  it('installs every main-line tool except the forbidden ones', async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'coworker-sprite-toolset-'))
    const dataDir = path.join(tmp, 'data')
    mkdirSync(dataDir, { recursive: true })
    let booted: Awaited<ReturnType<typeof createRuntimeFromConfig>> | undefined
    try {
      const config = loadConfig({
        COWORKER_DATA_DIR: dataDir,
        COWORKER_PROFILE: 'desktop',
        ADMIN__CONFIG_FILE: path.join(dataDir, 'admin_config.json'),
        COWORKER_IGNORE_DOTENV: '1',
        COWORKER_ENABLE_MOCK_PROVIDER: '1',
      })
      booted = await createRuntimeFromConfig(config)
      const sprite = booted.spriteManager.create({
        name: 'Boot Tools',
        role: 'Checks the assembled toolset',
      })

      const expected = [...definedToolNames(booted.runtime.tools)]
        .filter((name) => !SPRITE_FORBIDDEN_TOOLS.has(name))
        .sort()
      const actual = [...definedToolNames(sprite.runtime.tools)].sort()
      expect(actual).toEqual(expected)
      expect(actual).toEqual(
        expect.arrayContaining([
          'call_client_tool',
          'persona',
          'execute_code',
          'get_code_result',
          'kill_code_job',
          'search_web',
          'fetch_url',
          'view_image',
          'visual_analyze',
          'browser_open',
          'browser_list_sessions',
        ]),
      )
      for (const forbidden of SPRITE_FORBIDDEN_TOOLS) expect(actual).not.toContain(forbidden)
    } finally {
      try {
        if (booted) await booted.close()
      } finally {
        await flushLogging()
        resetLogging()
        rmSync(tmp, { recursive: true, force: true })
      }
    }
  })
})
