import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { resolveOpenAiCompatStoragePaths } from '../src/plugin.js'

const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

function tempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'coworker-openai-storage-'))
  tempDirs.push(dir)
  return dir
}

describe('openai-compat storage resolution', () => {
  it('ignores non-empty shared attachments when choosing fresh storage', () => {
    const dataDir = tempDir()
    const pluginDataDir = path.join(dataDir, 'plugins', 'builtin_channel-openai-compat')
    mkdirSync(path.join(dataDir, 'attachments'), { recursive: true })
    writeFileSync(path.join(dataDir, 'attachments', 'shared.png'), 'png')

    expect(resolveOpenAiCompatStoragePaths({}, { dataDir, pluginDataDir })).toEqual({
      detailsDir: path.join(pluginDataDir, 'openai_details'),
      attachmentsDir: path.join(pluginDataDir, 'attachments'),
      legacy: false,
    })
  })

  it('keeps both legacy paths when legacy openai_details contains data', () => {
    const dataDir = tempDir()
    const pluginDataDir = path.join(dataDir, 'plugins', 'builtin_channel-openai-compat')
    const legacyDetailsDir = path.join(dataDir, 'memory', 'openai_details')
    mkdirSync(legacyDetailsDir, { recursive: true })
    writeFileSync(path.join(legacyDetailsDir, 'call-1.json'), '{}')

    expect(resolveOpenAiCompatStoragePaths({}, { dataDir, pluginDataDir })).toEqual({
      detailsDir: legacyDetailsDir,
      attachmentsDir: path.join(dataDir, 'attachments'),
      legacy: true,
    })
  })
})
