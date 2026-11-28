import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { tr } from '@coworker/core'
import {
  CHANNEL_VERSION,
  CLIENT_VERSION,
  FALLBACK_WORKSPACE_VERSION,
  WeixinChannelManager,
  findWorkspaceVersion,
  resolveWorkspaceVersion,
  weixinClientVersion,
} from '../src/index.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, '../../..')
const rootVersion = (
  JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')) as {
    version: string
  }
).version

const tmpDirs: string[] = []

afterEach(() => {
  vi.restoreAllMocks()
  while (tmpDirs.length > 0) {
    rmSync(tmpDirs.pop()!, { recursive: true, force: true })
  }
})

function tmpDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix))
  tmpDirs.push(dir)
  return dir
}

describe('the version the Weixin channel reports', () => {
  it('is the version of the workspace package, from source and from the compiled output', () => {
    expect(rootVersion).toMatch(/^\d+\.\d+\.\d+/)
    expect(CHANNEL_VERSION).toBe(rootVersion)
    // `src/` is where vitest runs the module from, `dist/` where the server loads it.
    expect(findWorkspaceVersion(path.join(root, 'packages', 'channels', 'src'))).toBe(rootVersion)
    expect(findWorkspaceVersion(path.join(root, 'packages', 'channels', 'dist'))).toBe(rootVersion)
    // Only the workspace package counts, not a workspace member with another version.
    expect(findWorkspaceVersion(path.join(root, 'packages', 'i18n'))).toBe(rootVersion)
  })

  it('packs the client version like Python: major << 16 | minor << 8 | patch', () => {
    const [major, minor, patch] = rootVersion.split('.').map(Number)
    expect(CLIENT_VERSION).toBe(((major! << 16) | (minor! << 8) | patch!) >>> 0)
    expect(weixinClientVersion('1.2.3')).toBe(0x01_02_03)
    expect(weixinClientVersion('0.4.9')).toBe(0x00_04_09)
    // Only the digits of each segment count, and each part is cut to a byte.
    expect(weixinClientVersion('0.4.9-rc1')).toBe((4 << 8) | 91)
    expect(weixinClientVersion('300.1.2')).toBe((44 << 16) | (1 << 8) | 2)
    expect(weixinClientVersion('1.2')).toBe(0x01_02_00)
    expect(weixinClientVersion('')).toBe(0)
  })

  it('falls back to a known version, with a warning, when the workspace cannot be found', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(resolveWorkspaceVersion(tmpDir('coworker-version-less-'))).toEqual({
      version: FALLBACK_WORKSPACE_VERSION,
      found: false,
    })
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0]?.[0])).toContain(
      tr('channel.weixin.version_fallback', { fallback: FALLBACK_WORKSPACE_VERSION }),
    )
  })

  it('is what the channel sends to Weixin', async () => {
    const dir = tmpDir('coworker-version-wire-')
    mkdirSync(path.join(dir, 'memory'), { recursive: true })
    writeFileSync(
      path.join(dir, 'memory', 'weixin_connections.json'),
      JSON.stringify({
        connections: [
          {
            bot_instance_id: 'wx-bot-1',
            token: 'tok',
            base_url: 'https://ilink.invalid',
            weixin_user_id: 'owner',
            display_name: 'Main',
            enabled: true,
          },
        ],
      }),
    )
    let headers: Record<string, string> = {}
    let body: Record<string, unknown> = {}
    const manager = new WeixinChannelManager({
      dataDir: dir,
      enabled: true,
      fetchImpl: (async (input: string | URL, init?: RequestInit) => {
        if (String(input).endsWith('/ilink/bot/sendmessage')) {
          headers = init?.headers as Record<string, string>
          body = JSON.parse(String(init?.body)) as Record<string, unknown>
        }
        return new Response(JSON.stringify({ ret: 0 }))
      }) as typeof fetch,
    })
    await manager.send({ participant_id: 'weixin:wx-bot-1', content: 'hi' })
    expect(headers['iLink-App-ClientVersion']).toBe(String(CLIENT_VERSION))
    expect(body['base_info']).toEqual({
      channel_version: rootVersion,
      bot_agent: `Coworker/${rootVersion}`,
    })
  })
})
