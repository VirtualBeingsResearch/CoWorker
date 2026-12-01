import { mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { configureLogging, resetLogging, tr } from '@coworker/core'
import {
  attachmentDisplayName,
  AttachmentValidationError,
  ChannelAccessDeniedError,
  ChannelAccessPolicy,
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
  type ChannelAdapter,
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
    const probe: ChannelAdapter = {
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
    await expect(registry.startAll(async () => {})).rejects.toThrow('boot failed')
    expect(lines.at(-1)).toContain(
      '| ERROR    | [channels.registry] Channel runtime exited with error: boot failed',
    )
  })

  it('drops an inbound message that carries neither text nor an attachment', async () => {
    let deliver: ((msg: InboundChannelMessage) => Promise<void>) | null = null
    const probe: ChannelAdapter = {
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
})
