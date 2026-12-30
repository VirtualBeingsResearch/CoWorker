import { mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { configureLogging, resetLogging, tr } from '@coworker/core'
import type {
  ChannelAdapter as ContractChannelAdapter,
  ChannelDescriptor,
  ChannelHealthReport,
} from '@coworker/channel-contracts'
import { PluginHostError } from '@coworker/plugin-sdk'
import {
  assertChannelRegistration,
  attachmentDisplayName,
  AttachmentValidationError,
  ChannelAccessDeniedError,
  ChannelAccessPolicy,
  ChannelProgressCoordinator,
  ChannelRegistry,
  ChannelTrafficStore,
  parseContentDispositionFilename,
  rejectionDetails,
  resolveAttachmentMeta,
  resolveOutboundAttachmentPath,
  safeUploadError,
  saveInboundAttachment,
  sniffMediaFromBuffer,
  UploadTracker,
  type ChannelAdapter as LegacyChannelAdapter,
  type InboundChannelMessage,
} from '../src/index.js'

const tempDirs: string[] = []
afterEach(() => {
  resetLogging()
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

/** The logger's console lines for one test, every level included. */
function captureLogs() {
  const lines: string[] = []
  configureLogging({
    consoleLevel: 'debug',
    colorize: false,
    writeConsole: (line) => lines.push(line),
  })
  return lines
}

describe('@coworker/channels edge cases', () => {
  it('evaluates ChannelAccessPolicy denylist priority, direction overrides, and snapshot normalization', () => {
    const policy = new ChannelAccessPolicy({
      desktop: {
        allowlist: ['coworker-desktop:desk-*'],
        denylist: ['coworker-desktop:desk-banned:*'],
        outbound_allow: ['coworker-desktop:desk-special:*'],
        inbound_deny: ['coworker-desktop:desk-muted:*'],
      },
    })
    expect(policy.allows('desktop', 'inbound', 'coworker-desktop:desk-1:claude')).toBe(true)
    expect(policy.allows('desktop', 'inbound', 'coworker-desktop:desk-banned:claude')).toBe(false)
    expect(policy.allows('desktop', 'inbound', 'coworker-desktop:desk-muted:claude')).toBe(false)
    expect(policy.allows('desktop', 'outbound', 'coworker-desktop:desk-1:claude')).toBe(false)
    expect(policy.allows('desktop', 'outbound', 'coworker-desktop:desk-special:claude')).toBe(true)
    expect(() =>
      policy.assertAllowed('desktop', 'coworker-desktop:desk-banned:x', 'inbound'),
    ).toThrow(ChannelAccessDeniedError)
    expect(policy.snapshot()['desktop']?.allowlist).toEqual(['coworker-desktop:desk-*'])
  })

  it('rotates, persists, and filters ChannelTrafficStore entries across JSONL files', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'coworker-traffic-'))
    tempDirs.push(dir)
    const logPath = path.join(dir, 'channel_traffic.jsonl')
    const store = new ChannelTrafficStore(logPath, { maxBytes: 180, backups: 2, memoryLimit: 3 })

    for (let i = 0; i < 6; i += 1) {
      store.record({
        direction: i % 2 === 0 ? 'inbound' : 'outbound',
        channel: i % 3 === 0 ? 'telegram' : 'coworker_desktop',
        participant_id: `p-${i}`,
        status: i === 5 ? 'denied' : 'received',
        reason: i === 5 ? 'policy' : '',
      })
    }

    const denied = store.recent(10, { status: 'denied' })
    expect(denied).toHaveLength(1)
    expect(denied[0]?.participant_id).toBe('p-5')
    expect(store.recent(10, { channel: 'telegram' }).length).toBeGreaterThanOrEqual(1)
    expect(store.recent(0)).toEqual([])
  })

  it('logs a traffic entry that could not reach its file with the localized line and the reason', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'coworker-traffic-'))
    tempDirs.push(dir)
    // A directory where the log file belongs: nothing can be appended to it.
    const logPath = path.join(dir, 'channel_traffic.jsonl')
    mkdirSync(logPath)
    const lines = captureLogs()
    const store = new ChannelTrafficStore(logPath)
    expect(() =>
      store.record({
        direction: 'inbound',
        channel: 'telegram',
        participant_id: 'p-1',
        status: 'received',
      }),
    ).not.toThrow()
    // The Python line, as a warning of the traffic store, with the reason after the text.
    const writeFailed = tr('channel.traffic.write_failed', { error: '' }).trimEnd()
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain(`| WARNING  | [channels.traffic] ${writeFailed}`)
    expect(lines[0]?.slice(lines[0].indexOf(writeFailed) + writeFailed.length)).toMatch(/^:? ?\S/)
  })

  it('logs a message the access policy refuses at info, and a runtime that fails to start at error', async () => {
    const probe: LegacyChannelAdapter = {
      name: 'probe',
      participantPrefix: 'probe:',
      async start() {},
      async stop() {},
      async send() {},
      status: () => ({ name: 'probe', running: false }),
    }
    const registry = new ChannelRegistry(
      new ChannelAccessPolicy({ probe: { outbound_deny: ['probe:muted'] } }),
    )
    registry.register(probe)
    const lines = captureLogs()
    const refused = tr('tool_result.communicate.channel_access_denied', {
      channel: 'probe',
      participant: 'probe:muted',
    })
    await expect(
      registry.dispatch({ participant_id: 'probe:muted', message: 'x' }),
    ).rejects.toThrow(refused)
    const outboundDenied = tr('channel.access.outbound_denied', {
      channel: 'probe',
      participant: 'probe:muted',
    })
    expect(lines).toEqual([
      expect.stringContaining(`| INFO     | [channels.registry] ${outboundDenied}`),
    ])

    registry.register({
      ...probe,
      start: async () => {
        throw new Error('boot failed')
      },
    })
    // One broken runtime no longer aborts the whole startAll: the failure
    // surfaces as the channel's health and an error log line.
    await registry.startAll(async () => {})
    expect(registry.getHealth('probe')?.state).toBe('error')
    expect(registry.getHealth('probe')?.error).toContain('boot failed')
    expect(lines.at(-1)).toContain(
      '| ERROR    | [channels.registry] Channel runtime exited with error: boot failed',
    )
  })

  it('drops an inbound message that carries neither text nor an attachment', async () => {
    let deliver: ((msg: InboundChannelMessage) => Promise<void>) | null = null
    const probe: LegacyChannelAdapter = {
      name: 'probe',
      participantPrefix: 'probe:',
      async start(onInbound) {
        deliver = async (msg) => onInbound(msg)
      },
      async stop() {},
      async send() {},
      status: () => ({ name: 'probe', running: false }),
    }
    const traffic = new ChannelTrafficStore()
    const registry = new ChannelRegistry(new ChannelAccessPolicy(), traffic)
    registry.register(probe)
    const delivered: InboundChannelMessage[] = []
    const lines = captureLogs()
    await registry.startAll(async (msg) => {
      delivered.push(msg)
    })

    const inbound = (content: string, attachments?: InboundChannelMessage['attachments']) =>
      deliver!({
        channel: 'probe',
        participant_id: 'probe:alice',
        conversation_id: null,
        content,
        ...(attachments ? { attachments } : {}),
      })

    await inbound('')
    await inbound('   ')
    expect(delivered).toEqual([])
    // It was received, there is simply nothing in it: the traffic says which.
    expect(traffic.recent(5, { status: 'received' }).map((entry) => entry.reason)).toEqual([
      'empty',
      'empty',
    ])
    expect(lines.at(-1)).toContain(
      `${'DEBUG'.padEnd(8)} | [channels.registry] Dropped empty inbound message from probe:alice via probe`,
    )

    // Either kind of payload still reaches the agent, an attachment alone too.
    await inbound('hi')
    await inbound('', [{ filename: 'a.png', media_type: 'image/png', saved_path: '/tmp/a.png' }])
    expect(delivered.map((msg) => msg.content)).toEqual(['hi', ''])
    expect(delivered[1]?.attachments).toHaveLength(1)
    await registry.stopAll()
  })

  it('sanitizes attachment filenames, sniffs magic headers, and guards outbound upload paths/errors', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'coworker-att-'))
    tempDirs.push(dir)

    expect(parseContentDispositionFilename('attachment; filename="report%20v2.pdf"')).toBe(
      'report v2.pdf',
    )
    expect(
      parseContentDispositionFilename("attachment; filename*=utf-8''%E6%B5%8B%E8%AF%95.txt"),
    ).toBe('测试.txt')

    const pdfBuf = Buffer.from('%PDF-1.7\nbody')
    expect(sniffMediaFromBuffer(pdfBuf)).toEqual({ mime: 'application/pdf', ext: '.pdf' })

    const meta = resolveAttachmentMeta({
      buffer: pdfBuf,
      preferredFilename: '../../etc/passwd.bin',
      fallbackBasename: 'doc',
      fallbackMime: 'application/octet-stream',
    })
    expect(meta.mediaType).toBe('application/pdf')
    expect(meta.filename.endsWith('.pdf')).toBe(true)

    const saved = saveInboundAttachment({
      dataDir: dir,
      buffer: pdfBuf,
      filename: meta.filename,
      mediaType: meta.mediaType,
    })
    expect(readFileSync(saved.saved_path).equals(pdfBuf)).toBe(true)

    expect(attachmentDisplayName({ path: '/tmp/hello/chart.png' })).toBe('chart.png')
    expect(resolveOutboundAttachmentPath('docs/a.txt', dir)).toBe(path.resolve(dir, 'docs/a.txt'))
    expect(rejectionDetails([['f1', 'too large']])).toBe('f1 (too large)')
    expect(safeUploadError(new AttachmentValidationError('bad path'))).toBe('bad path')
    expect(safeUploadError(new Error('secret https://internal:pass@host/file'))).not.toContain(
      'pass',
    )

    const tracker = new UploadTracker()
    let finished = false
    tracker.schedule(async () => {
      await new Promise((r) => setTimeout(r, 15))
      finished = true
    })
    expect(tracker.activeCount).toBe(1)
    await tracker.drain()
    expect(finished).toBe(true)
    expect(tracker.activeCount).toBe(0)
    await tracker.cancel()
  })

  it('guards descriptor registrations against duplicate ids, prefixes, and builtin-only capabilities', () => {
    const registry = new ChannelRegistry()
    const descriptor = (patch: Partial<ChannelDescriptor> = {}): ChannelDescriptor => ({
      id: 'probe',
      displayName: 'Probe',
      ...patch,
    })
    const adapter: ContractChannelAdapter = {
      async start() {},
      async stop() {},
      async send() {},
      status: () => ({ name: 'probe', running: false, health: 'stopped' }),
    }

    registry.registerDescriptor(descriptor({ isFallback: true }), adapter, {
      trustTier: 'builtin',
    })
    expect(() =>
      registry.registerDescriptor(descriptor(), adapter, { trustTier: 'builtin' }),
    ).toThrow(expect.objectContaining({ code: 'duplicate_channel' }))

    // A second builtin fallback, and a non-builtin fallback, are both refused.
    expect(() =>
      registry.registerDescriptor(descriptor({ id: 'stream', isFallback: true }), adapter, {
        trustTier: 'builtin',
      }),
    ).toThrow(expect.objectContaining({ code: 'forbidden_channel_capability' }))
    expect(() =>
      registry.registerDescriptor(descriptor({ id: 'local-fb', isFallback: true }), adapter, {
        trustTier: 'local',
      }),
    ).toThrow(expect.objectContaining({ code: 'forbidden_channel_capability' }))
    expect(() =>
      registry.registerDescriptor(
        descriptor({ id: 'local-managed', spriteAuthorization: 'channel_managed' }),
        adapter,
        { trustTier: 'local' },
      ),
    ).toThrow(expect.objectContaining({ code: 'forbidden_channel_capability' }))

    // Malformed ids never register.
    expect(() =>
      assertChannelRegistration(descriptor({ id: 'Bad-Id' }), 'builtin', { descriptors: [] }),
    ).toThrow(PluginHostError)

    // Prefixes collide with both descriptors and legacy adapters.
    const legacy: LegacyChannelAdapter = {
      name: 'legacy',
      participantPrefix: 'taken:',
      async start() {},
      async stop() {},
      async send() {},
      status: () => ({ name: 'legacy', running: false }),
    }
    const legacyRegistry = new ChannelRegistry()
    legacyRegistry.register(legacy)
    expect(() =>
      legacyRegistry.registerDescriptor(descriptor({ prefixes: ['taken:'] }), adapter, {
        trustTier: 'builtin',
      }),
    ).toThrow(expect.objectContaining({ code: 'duplicate_channel_prefix' }))
    expect(() =>
      legacyRegistry.registerDescriptor(descriptor({ id: 'legacy' }), adapter, {
        trustTier: 'builtin',
      }),
    ).toThrow(expect.objectContaining({ code: 'duplicate_channel' }))

    // A builtin channel may take over the fallback when none exists yet.
    const fallbackRegistry = new ChannelRegistry()
    fallbackRegistry.registerDescriptor(descriptor({ id: 'stream', isFallback: true }), adapter, {
      trustTier: 'builtin',
    })
    expect(fallbackRegistry.listChannelDescriptors().map((d) => d.id)).toEqual(['stream'])
    expect(fallbackRegistry.getDescriptorEntry('stream')?.trustTier).toBe('builtin')
    fallbackRegistry.unregister('stream')
    expect(fallbackRegistry.getDescriptorEntry('stream')).toBeUndefined()
  })

  it('stores channel health reports and notifies listeners only on change', () => {
    const registry = new ChannelRegistry()
    const seen: Array<[string, ChannelHealthReport]> = []
    const unsubscribe = registry.onHealthChange((id, report) => seen.push([id, report]))

    registry.reportHealth('probe', { state: 'degraded', summary: 'slow' })
    registry.reportHealth('probe', { state: 'degraded', summary: 'slow' })
    registry.reportHealth('probe', { state: 'healthy', metrics: { queue: 0 } })

    expect(seen).toEqual([
      ['probe', { state: 'degraded', summary: 'slow' }],
      ['probe', { state: 'healthy', metrics: { queue: 0 } }],
    ])
    expect(registry.getHealth('probe')).toEqual({ state: 'healthy', metrics: { queue: 0 } })
    expect(registry.getHealth('missing')).toBeNull()

    unsubscribe()
    registry.reportHealth('probe', { state: 'error', error: 'boom' })
    expect(seen).toHaveLength(2)
  })

  it('closes only the stopped channel placeholders, labeled channel_stopped', async () => {
    const opened: string[] = []
    const closed: Array<[string, string]> = []
    const makeAdapter = (name: string): ContractChannelAdapter => ({
      async start() {},
      async stop() {},
      async send() {},
      status: () => ({ name, running: false, health: 'stopped' }),
      capabilitiesFor: () => ({
        conversation_id: false,
        attachments: false,
        extra: false,
        progress: true,
      }),
      progress: {
        async open(event) {
          opened.push(`${name}:${event.participant_id}`)
          return {
            channel: name,
            participant_id: event.participant_id,
            state: { text: '' },
            restorable: false,
          }
        },
        async overwrite() {
          return { ok: true }
        },
        async close(handle, text) {
          closed.push([handle.channel, text])
        },
      },
    })
    const registry = new ChannelRegistry(new ChannelAccessPolicy())
    registry.registerDescriptor(
      { id: 'probe', displayName: 'probe', prefixes: ['probe:'] },
      makeAdapter('probe'),
      { trustTier: 'builtin' },
    )
    registry.registerDescriptor(
      { id: 'other', displayName: 'other', prefixes: ['other:'] },
      makeAdapter('other'),
      { trustTier: 'builtin' },
    )
    const coordinator = new ChannelProgressCoordinator({
      registry,
      config: { enabled: true, replyReminderSeconds: 60, timeoutSeconds: 600 },
    })
    registry.setProgressCoordinator(coordinator)

    await coordinator.onInbound({
      channel: 'probe',
      participant_id: 'probe:alice',
      conversation_id: null,
      content: 'hi',
    })
    await coordinator.onInbound({
      channel: 'other',
      participant_id: 'other:bob',
      conversation_id: null,
      content: 'hello',
    })
    expect(opened).toEqual(['probe:probe:alice', 'other:other:bob'])

    await coordinator.closeChannelPlaceholders('probe')
    expect(closed).toEqual([['probe', tr('channel.progress.channel_stopped')]])
    expect(
      coordinator.livePlaceholders().some((p) => p.participant_id === 'other:bob' && p.handle),
    ).toBe(true)

    // Stopping a channel through the registry closes its placeholders first.
    await registry.stopOne('other')
    expect(closed).toHaveLength(2)
    expect(closed[1]).toEqual(['other', tr('channel.progress.channel_stopped')])
    expect(coordinator.livePlaceholders().some((p) => p.handle)).toBe(false)
  })

  it('preserves explicit health reported during start() and honors stopped status when silent', async () => {
    const registry = new ChannelRegistry()
    registry.registerDescriptor(
      { id: 'explicit', displayName: 'Explicit', prefixes: ['exp:'] },
      {
        async start(ctx) {
          ctx.reportHealth({ state: 'degraded', summary: 'warming up', metrics: { active: 1 } })
        },
        async stop() {},
        async send() {},
        status: () => ({ running: true, health: 'healthy' }),
      },
      { trustTier: 'local', pluginId: 'local:explicit-channel' },
    )
    registry.registerDescriptor(
      { id: 'idle', displayName: 'Idle', prefixes: ['idle:'] },
      {
        async start() {},
        async stop() {},
        async send() {},
        status: () => ({ running: false, health: 'stopped' }),
      },
      { trustTier: 'builtin', pluginId: 'builtin:idle-channel' },
    )

    await registry.startAll(async () => {})
    const byId = new Map(registry.listStatuses().map((s) => [s.id, s]))

    // Explicit report during start() is preserved intact (summary + metrics + state).
    expect(byId.get('explicit')).toMatchObject({
      id: 'explicit',
      pluginId: 'local:explicit-channel',
      health: 'degraded',
      summary: 'warming up',
      metrics: { active: 1 },
    })
    // Silent adapter with running:false stays stopped instead of being forced healthy.
    expect(byId.get('idle')).toMatchObject({
      id: 'idle',
      pluginId: 'builtin:idle-channel',
      running: false,
      health: 'stopped',
    })
    expect(registry.listStatus().map((s) => s.name)).toEqual(['explicit', 'idle'])
  })
})
