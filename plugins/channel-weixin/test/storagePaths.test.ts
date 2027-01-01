import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { resolveWeixinStoragePaths } from '../src/plugin.js'

const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

function tempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'coworker-weixin-storage-'))
  tempDirs.push(dir)
  return dir
}

describe('weixin storage resolution', () => {
  it('uses pluginDataDir for fresh installs even when shared attachments exist', () => {
    const dataDir = tempDir()
    const pluginDataDir = path.join(dataDir, 'plugins', 'builtin_channel-weixin')
    mkdirSync(path.join(dataDir, 'attachments'), { recursive: true })
    writeFileSync(path.join(dataDir, 'attachments', 'shared.png'), 'png')

    expect(
      resolveWeixinStoragePaths({}, { dataDir, pluginDataDir, workspaceRoot: dataDir }),
    ).toEqual({
      dataDir: pluginDataDir,
      stateDir: path.join(pluginDataDir, 'memory'),
      workspaceRoot: dataDir,
      legacy: false,
    })
  })

  it('keeps the legacy data and state paths when legacy weixin state files exist', () => {
    const dataDir = tempDir()
    const pluginDataDir = path.join(dataDir, 'plugins', 'builtin_channel-weixin')
    mkdirSync(path.join(dataDir, 'memory'), { recursive: true })
    writeFileSync(path.join(dataDir, 'memory', 'weixin_connections.json'), '{}')

    expect(
      resolveWeixinStoragePaths({}, { dataDir, pluginDataDir, workspaceRoot: dataDir }),
    ).toEqual({
      dataDir,
      stateDir: path.join(dataDir, 'memory'),
      workspaceRoot: dataDir,
      legacy: true,
    })
  })
})
