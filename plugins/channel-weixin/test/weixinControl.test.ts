import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { tr } from '@coworker/core'
import { ChannelRegistry } from '@coworker/channels'
import { WeixinChannelManager } from '../src/index.js'

const tmpDirs: string[] = []
afterEach(async () => {
  while (tmpDirs.length > 0) {
    rmSync(tmpDirs.pop()!, { recursive: true, force: true })
  }
})

function tmpDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix))
  tmpDirs.push(dir)
  return dir
}

interface StatusStep {
  status: string
  botId?: string
  token?: string
}

function boot(options: { enabled?: boolean } = {}) {
  const dir = tmpDir('coworker-weixin-control-')
  mkdirSync(path.join(dir, 'memory'), { recursive: true })
  const connectionsPath = path.join(dir, 'memory', 'weixin_connections.json')
  writeFileSync(
    connectionsPath,
    JSON.stringify({
      connections: [
        {
          bot_instance_id: 'wx-bot-1',
          token: 'tok-1',
          base_url: 'https://ilink.invalid',
          weixin_user_id: 'u1',
          display_name: 'Main',
          enabled: true,
        },
      ],
    }),
  )
  const calls: Array<{ url: string; method?: string; body?: string }> = []
  const statusSteps: StatusStep[] = []
  const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 })
  const manager = new WeixinChannelManager({
    dataDir: dir,
    enabled: options.enabled ?? true,
    retrySeconds: 0.02,
    fetchImpl: (async (input: string | URL, init?: RequestInit) => {
      const url = String(input)
      calls.push({ url, method: init?.method, body: init?.body ? String(init.body) : undefined })
      if (url.includes('/ilink/bot/get_bot_qrcode')) {
        return json({ qrcode: 'qr-1', qrcode_img_content: 'https://weixin.qq.com/x/demo' })
      }
      if (url.includes('/ilink/bot/get_qrcode_status')) {
        const step = statusSteps.shift() ?? { status: 'wait' }
        return json({
          status: step.status,
          ...(step.botId ? { ilink_bot_id: step.botId } : {}),
          ...(step.token ? { bot_token: step.token } : {}),
          ilink_user_id: 'user-new',
        })
      }
      if (url.endsWith('/ilink/bot/getupdates')) {
        await new Promise((r) => setTimeout(r, 20))
        return json({ msgs: [] })
      }
      return json({ ret: 0 })
    }) as typeof fetch,
  })
  const registry = new ChannelRegistry()
  registry.registerDescriptor(
    {
      id: 'weixin',
      displayName: 'Weixin Claw',
      prefixes: ['weixin:'],
      requiresKnownParticipant: true,
    },
    manager,
    {
      trustTier: 'builtin',
    },
  )
  registry.setContextFactory((id) =>
    registry.createContext(id, { dataDir: dir, workspaceRoot: '' }),
  )
  const control = (extra: Record<string, unknown>) =>
    registry.dispatch({ participant_id: 'weixin:control', message: '', extra })
  const readConnections = () =>
    (
      JSON.parse(readFileSync(connectionsPath, 'utf8')) as {
        connections: Array<{ bot_instance_id: string }>
      }
    ).connections.map((c) => c.bot_instance_id)
  return { manager, registry, dir, calls, statusSteps, control, readConnections }
}

describe('weixin:control connection actions', () => {
  it('declares the control address and resolves connections by id or display name', async () => {
    const { manager, registry, control } = boot()
    await registry.startAll(() => {})

    expect(manager.capabilitiesFor('weixin:control')).toEqual({
      conversation_id: false,
      attachments: false,
      extra: true,
    })
    expect(manager.capabilitiesFor('weixin:wx-bot-1')).toEqual({
      conversation_id: false,
      attachments: true,
      extra: false,
    })
    expect(manager.listConnections().map((c) => [c.participant_id, c.kind])).toEqual([
      ['weixin:control', 'weixin:control'],
      ['weixin:wx-bot-1', 'weixin:direct'],
    ])
    expect(manager.listConnections()[0]?.display_name).toBe(tr('channel.weixin.control_name'))
    expect((await registry.listConnections()).map((c) => c.participant_id)).toContain(
      'weixin:control',
    )
    expect(manager.resolveParticipant('wx-bot-1')).toBe('weixin:wx-bot-1')
    expect(manager.resolveParticipant('Main')).toBe('weixin:wx-bot-1')
    expect(manager.resolveParticipant('nobody')).toBeNull()

    await expect(control({ action: 'sing' })).rejects.toThrow(
      tr('tool_result.communicate.weixin_control_action', { action: 'sing' }),
    )
    await registry.stopAll()
  })

  it('starts a pairing session whose QR code is a PNG file the model can send', async () => {
    const { registry, control, calls, statusSteps, readConnections, manager, dir } = boot()
    await registry.startAll(() => {})

    // No session yet
    await expect(control({ action: 'status' })).rejects.toThrow(
      tr('tool_result.communicate.weixin_control_no_pairing'),
    )

    const started = await control({ action: 'connect' })
    const pairing = manager.managementSnapshot().pairing!
    expect(started).toBe(
      tr('tool_result.communicate.weixin_control_started', {
        session: pairing.session_id,
        path: pairing.qrcode_path,
        status: 'wait',
      }),
    )
    // The QR code is on disk in the data directory as a real PNG.
    expect(path.dirname(pairing.qrcode_path)).toBe(path.join(dir, 'memory'))
    expect(path.basename(pairing.qrcode_path)).toBe(`weixin-pairing-${pairing.session_id}.png`)
    expect(existsSync(pairing.qrcode_path)).toBe(true)
    expect(readFileSync(pairing.qrcode_path).subarray(0, 8)).toEqual(
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    )
    expect(pairing.qrcode_content).toBe('https://weixin.qq.com/x/demo')
    expect(pairing.qrcode_data_url.startsWith('data:image/png;base64,')).toBe(true)
    expect(calls.some((c) => c.url.includes('/ilink/bot/get_bot_qrcode'))).toBe(true)

    await expect(control({ action: 'status' })).resolves.toBe(
      tr('tool_result.communicate.weixin_control_status', {
        session: pairing.session_id,
        status: 'wait',
      }),
    )

    // A verification code is forwarded to Weixin; a confirmed scan adds the connection.
    await expect(control({ action: 'verify' })).rejects.toThrow(
      tr('tool_result.communicate.weixin_control_session'),
    )
    await expect(control({ action: 'verify', session_id: pairing.session_id })).rejects.toThrow(
      tr('tool_result.communicate.weixin_control_verify_code'),
    )
    statusSteps.push({ status: 'confirmed', botId: 'wx-bot-new', token: 'tok-new' })
    await expect(
      control({ action: 'verify', session_id: pairing.session_id, verify_code: '123456' }),
    ).resolves.toBe(
      tr('tool_result.communicate.weixin_control_status', {
        session: pairing.session_id,
        status: 'confirmed',
      }),
    )
    expect(
      calls.some(
        (c) => c.url.includes('/get_qrcode_status') && c.url.includes('verify_code=123456'),
      ),
    ).toBe(true)
    expect(readConnections()).toEqual(['wx-bot-1', 'wx-bot-new'])
    await expect(control({ action: 'status' })).resolves.toBe(
      tr('tool_result.communicate.weixin_control_confirmed', {
        session: pairing.session_id,
        participant: 'weixin:wx-bot-new',
      }),
    )
    // The QR image outlives the confirmation so a slow send still finds it.
    expect(existsSync(pairing.qrcode_path)).toBe(true)

    // A failed control call reports the underlying reason.
    statusSteps.length = 0
    await expect(
      control({ action: 'verify', session_id: 'not-a-session', verify_code: '1' }),
    ).rejects.toThrow(
      tr('tool_result.communicate.weixin_control_failed', {
        error: tr('channel.weixin.pairing_unavailable'),
      }),
    )
    await registry.stopAll()
  })

  it('removes a connection only with an explicit confirmation', async () => {
    const { registry, control, readConnections, manager } = boot()
    await registry.startAll(() => {})

    await expect(control({ action: 'remove' })).rejects.toThrow(
      tr('tool_result.communicate.weixin_control_instance'),
    )
    await expect(control({ action: 'remove', bot_instance_id: 'wx-bot-1' })).rejects.toThrow(
      tr('tool_result.communicate.weixin_control_confirm_remove', { instance: 'wx-bot-1' }),
    )
    expect(readConnections()).toEqual(['wx-bot-1'])
    await expect(
      control({ action: 'remove', bot_instance_id: 'ghost', confirm: true }),
    ).rejects.toThrow(
      tr('tool_result.communicate.weixin_control_unknown_instance', { instance: 'ghost' }),
    )
    await expect(
      control({ action: 'remove', bot_instance_id: 'wx-bot-1', confirm: true }),
    ).resolves.toBe(tr('tool_result.communicate.weixin_control_removed', { instance: 'wx-bot-1' }))
    expect(readConnections()).toEqual([])
    expect(manager.listConnections().map((c) => c.participant_id)).toEqual(['weixin:control'])
    await registry.stopAll()
  })

  it('refuses to pair while the channel is disabled', async () => {
    const { registry, control, calls } = boot({ enabled: false })
    await registry.startAll(() => {})
    await expect(control({ action: 'connect' })).rejects.toThrow(
      tr('tool_result.communicate.weixin_control_failed', { error: tr('channel.weixin.disabled') }),
    )
    expect(calls).toHaveLength(0)
    await registry.stopAll()
  })
})
