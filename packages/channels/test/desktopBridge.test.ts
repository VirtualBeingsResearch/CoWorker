import { mkdtempSync, readFileSync, rmSync, utimesSync, existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ShortTermMemory, configureLocale, withLocale } from '@coworker/core'
import {
  DesktopDispatcher,
  DesktopRegistry,
  isDesktopProtocolParticipant,
  isValidDesktopActorId,
  parseDesktopEnvelope,
  renderDesktopInbound,
  type DesktopEnvelope,
} from '../src/index.js'

const PARTICIPANT = 'coworker-desktop:desk-a:claude:cw:p1'
const tempDirs: string[] = []

function makeTmpDir(prefix = 'coworker-desktop-bridge-'): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  configureLocale('zh-CN')
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

function makeSnapshot(actor = 'claude'): Record<string, unknown> {
  return {
    desktop_id: 'desk-a',
    display_name: 'Alice Desktop',
    actor_id: actor,
    available: true,
    required_skill: 'coworker-desktop',
    projects: [
      {
        project_id: 'd:/projects/coworker',
        name: 'coworker',
        path: 'D:\\Projects\\coworker',
        matched_conversation_count: 2,
        shown_conversation_count: 1,
        complete: false,
        truncated: true,
        recent_conversations: [
          {
            conversation_id: 'thread-1',
            title: '修复项目快照标题过长测试内容',
            writable: true,
            updated_at: '2026-07-14T00:00:00Z',
            mode: 'default',
          },
        ],
      },
      {
        project_id: 'no-project',
        name: '对话',
        scope: 'conversation',
        recent_conversations: [{ conversation_id: 'chat-1', title: '普通对话' }],
      },
    ],
  }
}

function envelope(
  type: string,
  payload: Record<string, unknown> = {},
  options: { conversationId?: string; requestId?: string; protocolVersion?: number } = {},
): DesktopEnvelope {
  return {
    protocol_version: options.protocolVersion ?? 1,
    message_id: 'msg-1',
    created_at: '2026-07-15T00:00:00Z',
    type,
    payload,
    ...(options.conversationId !== undefined ? { conversation_id: options.conversationId } : {}),
    ...(options.requestId !== undefined ? { request_id: options.requestId } : {}),
  }
}

function detailPathFrom(content: string): string {
  const m = content.match(/见文件：(.*?)，可用 read_file/)
  if (!m?.[1]) {
    throw new Error(`No detail-file pointer in content: ${content}`)
  }
  return m[1]
}

describe('DesktopRegistry & DesktopDispatcher parity', () => {
  it('consumes actor snapshot, persists latest.json, creates system-managed pin, and cleans up on disconnect', () => {
    const dir = makeTmpDir()
    const stm = new ShortTermMemory()
    const registry = new DesktopRegistry(stm, dir)
    const dispatcher = new DesktopDispatcher(registry)
    const participant = 'coworker-desktop:desk-a:claude:cw:123'
    registry.updateConnections([participant])

    const result = dispatcher.route(
      envelope('desktop.actor.snapshot', makeSnapshot('claude')),
      participant,
    )
    expect(result).toBeNull()
    expect(registry.actors['desk-a:claude']?.participant_id).toBe(participant)

    const persisted = path.join(dir, 'desk-a', 'claude', 'latest.json')
    expect(existsSync(persisted)).toBe(true)

    const pin = stm.listPinned().find((item) => item.pin_id === 'coworker_desktop_registry')
    expect(pin).toBeDefined()
    expect(pin?.system_managed).toBe(true)
    expect(pin?.content).toContain('coworker-desktop` Skill')
    expect(pin?.content).toContain(participant)
    expect(pin?.content).toContain('- Alice Desktop')
    expect(pin?.content).toContain('claude → participant_id=')
    expect(pin?.content).toContain('coworker · project_id=d:/projects/coworker')
    expect(pin?.content).not.toContain('D:\\Projects\\coworker')
    expect(pin?.content).toContain('近期仅展示 1/2')
    expect(pin?.content).toContain('thread-1 · 修复项目快照标题过长测试内容（2026-07-14）')
    expect(pin?.content).toContain('- 对话')
    expect(pin?.content).toContain('chat-1 · 普通对话')

    registry.updateConnections([])
    expect(registry.actors).toEqual({})
    expect(stm.listPinned().some((item) => item.pin_id === 'coworker_desktop_registry')).toBe(false)
  })

  it('ignores flat legacy conversations and limits recent conversations per actor to 4', () => {
    const dir = makeTmpDir()
    const stm = new ShortTermMemory()
    const registry = new DesktopRegistry(stm, dir)

    const legacy = makeSnapshot('claude')
    delete legacy['projects']
    legacy['conversations'] = [{ conversation_id: 'legacy-thread', title: 'Legacy' }]
    expect(registry.ingestSnapshot(legacy, 'desktop')).toBe(true)
    const pinLegacy = stm.listPinned().find((i) => i.pin_id === 'coworker_desktop_registry')
    expect(pinLegacy?.content).toContain('无近期会话')
    expect(pinLegacy?.content).not.toContain('legacy-thread')

    const many = makeSnapshot('claude')
    const projects = many['projects'] as Array<Record<string, unknown>>
    projects[0]!['matched_conversation_count'] = 6
    projects[0]!['complete'] = true
    projects[0]!['truncated'] = false
    projects[0]!['recent_conversations'] = Array.from({ length: 6 }, (_, i) => ({
      conversation_id: `claude-thread-${i}`,
      title: `会话 ${i}`,
      updated_at: `2026-07-1${i}T00:00:00Z`,
    }))
    registry.ingestSnapshot(many, PARTICIPANT)
    const pinMany = stm.listPinned().find((i) => i.pin_id === 'coworker_desktop_registry')
    expect(pinMany?.content).toContain('claude-thread-5')
    expect(pinMany?.content).toContain('claude-thread-2')
    expect(pinMany?.content).not.toContain('claude-thread-1')
    expect(pinMany?.content).toContain('近期仅展示 4/6')
  })

  it('suppresses ack/resolved/unsupported protocol and renders command/error/unknown events', () => {
    const dir = makeTmpDir()
    const dispatcher = new DesktopDispatcher(new DesktopRegistry(new ShortTermMemory(), dir))

    expect(
      dispatcher.route(
        envelope('desktop.command.result', { request_id: 'r-1', ok: true }),
        PARTICIPANT,
      ),
    ).toBeNull()
    expect(
      dispatcher.route(
        envelope('desktop.server_request.resolved', { server_request_id: '0' }),
        PARTICIPANT,
      ),
    ).toBeNull()
    expect(
      dispatcher.route(
        envelope('desktop.command.result', { ok: true }, { protocolVersion: 99 }),
        PARTICIPANT,
      ),
    ).toBeNull()
    expect(renderDesktopInbound({ not: 'an-envelope' }, PARTICIPANT, dispatcher)).toBeNull()
    expect(parseDesktopEnvelope({ type: 'desktop.error', protocol_version: 'bad' })).toBeNull()

    const rejected = dispatcher.route(
      envelope('desktop.command.result', { request_id: 'r-1', ok: false }),
      PARTICIPANT,
    )
    expect(rejected).toContain('错误')

    const shortErr = dispatcher.route(
      envelope('desktop.error', { message: 'boom' }, { requestId: 'err-2' }),
      PARTICIPANT,
    )
    expect(shortErr).toBe('[CoWorker Desktop 错误]\n内容：boom')

    const unknown = dispatcher.route(envelope('desktop.something.new', { foo: 'bar' }), PARTICIPANT)
    expect(unknown).toContain('desktop.something.new')
  })

  it('renders Codex & Claude approval and AskUserQuestion templates accurately (including English locale)', () => {
    const dir = makeTmpDir()
    const dispatcher = new DesktopDispatcher(new DesktopRegistry(new ShortTermMemory(), dir))

    const codexApproval = dispatcher.route(
      envelope(
        'desktop.approval.requested',
        {
          codex_id: 'codex-local',
          server_request_id: 'srv-123',
          method: 'item/permissions/requestApproval',
          params: { command: 'git push' },
        },
        { conversationId: 'thread-1' },
      ),
      PARTICIPANT,
    )
    expect(codexApproval).toContain('审批请求')
    expect(codexApproval).toContain('Codex')
    expect(codexApproval).toContain('"server_request_id":"srv-123"')
    expect(codexApproval).toContain('"decision":"accept"')
    expect(codexApproval).toContain('thread-1')
    expect(codexApproval).toContain('permissions response')

    const claudeApproval = dispatcher.route(
      envelope(
        'desktop.approval.requested',
        {
          actor_id: 'claude',
          request_id: 'req-abc',
          session_id: 'session-1',
          tool_name: 'Bash',
          input: { command: 'rm -rf /' },
        },
        { conversationId: 'session-1' },
      ),
      PARTICIPANT,
    )
    expect(claudeApproval).toContain('Claude')
    expect(claudeApproval).toContain('"request_id":"req-abc"')

    const askUser = dispatcher.route(
      envelope(
        'desktop.user_input.requested',
        {
          actor_id: 'claude',
          request_id: 'q-1',
          session_id: 'session-1',
          tool_name: 'AskUserQuestion',
          input: {
            questions: [
              {
                question: 'Which database should we use?',
                options: [{ label: 'JSON', description: 'local file' }],
              },
            ],
          },
        },
        { conversationId: 'session-1' },
      ),
      PARTICIPANT,
    )
    expect(askUser).toContain('提问请求')
    expect(askUser).toContain('Which database should we use?')
    expect(askUser).toContain('JSON')
    expect(askUser).toContain('user_input_request_id')
    expect(askUser).toContain('"q-1"')
    expect(askUser).toContain('answers')

    withLocale('en', () => {
      const enApproval = dispatcher.route(
        envelope(
          'desktop.approval.requested',
          {
            actor_id: 'claude',
            request_id: 'req-en',
            tool_name: 'Bash',
            input: { command: 'ls' },
          },
          { conversationId: 'sess-en' },
        ),
        PARTICIPANT,
      )
      expect(enApproval).toContain('[CoWorker Desktop approval request]')
    })
  })

  it('folds long errors, AskUserQuestion descriptions, and thread events and prunes old/excess details', () => {
    const dir = makeTmpDir()
    const registry = new DesktopRegistry(new ShortTermMemory(), dir, {
      maxFiles: 10,
      maxAgeMs: 7 * 24 * 3600 * 1000,
    })
    const dispatcher = new DesktopDispatcher(registry)

    const longErrMsg = 'boom-'.repeat(200)
    const foldedErr = dispatcher.route(
      envelope('desktop.error', { message: longErrMsg }, { requestId: 'err-1' }),
      PARTICIPANT,
    )!
    expect(foldedErr).toContain('read_file')
    expect(foldedErr).not.toContain(longErrMsg)
    const errFile = detailPathFrom(foldedErr)
    expect(readFileSync(errFile, 'utf8')).toContain(longErrMsg)

    const longDesc = '选项说明-'.repeat(60)
    const questions = Array.from({ length: 4 }, (_, i) => ({
      question: `第 ${i + 1} 题：选什么？`,
      options: [
        { label: `选项A${i}`, description: longDesc },
        { label: `选项B${i}`, description: longDesc },
      ],
    }))
    const foldedQ = dispatcher.route(
      envelope(
        'desktop.user_input.requested',
        {
          actor_id: 'claude',
          request_id: 'q-long',
          session_id: 'session-1',
          input: { questions },
        },
        { conversationId: 'session-1' },
      ),
      PARTICIPANT,
    )!
    expect(foldedQ).toContain('read_file')
    expect(foldedQ).toContain('第 1 题')
    expect(foldedQ).toContain('选项A0')
    expect(foldedQ).not.toContain(longDesc)
    expect(readFileSync(detailPathFrom(foldedQ), 'utf8')).toContain(longDesc)

    const longThreadMsg = 'hello-'.repeat(200)
    const foldedThread = dispatcher.route(
      envelope('desktop.thread.event', { message: longThreadMsg }, { requestId: 't-1' }),
      PARTICIPANT,
    )!
    expect(foldedThread).toContain('read_file')
    expect(readFileSync(detailPathFrom(foldedThread), 'utf8')).toBe(longThreadMsg)

    // Age pruning
    const dirAge = makeTmpDir('coworker-detail-age-')
    const regAge = new DesktopRegistry(new ShortTermMemory(), dirAge)
    const fresh = regAge.writeDetail('fresh', 'fresh content')
    const stale = regAge.writeDetail('stale', 'stale content')
    const oldSec = Math.floor((Date.now() - 8 * 24 * 3600 * 1000) / 1000)
    utimesSync(stale, oldSec, oldSec)
    regAge.pruneDetails()
    expect(existsSync(fresh)).toBe(true)
    expect(existsSync(stale)).toBe(false)

    // Count pruning with deterministic tie-breaking
    const dirCount = makeTmpDir('coworker-detail-count-')
    const regWriter = new DesktopRegistry(new ShortTermMemory(), dirCount, { maxFiles: 10 })
    const paths = ['k0', 'k1', 'k2', 'k3'].map((k) => regWriter.writeDetail(k, k))
    const sameSec = Math.floor(Date.now() / 1000) - 5
    for (const p of paths) {
      utimesSync(p, sameSec, sameSec)
    }
    const regCount = new DesktopRegistry(new ShortTermMemory(), dirCount, { maxFiles: 2 })
    regCount.pruneDetails()
    const surviving = paths.filter((p) => existsSync(p)).map((p) => path.basename(p))
    expect(surviving).toEqual(['k2.txt', 'k3.txt'])
  })
})

describe('dynamic Desktop/DSH actor protocol', () => {
  it('accepts dynamic actor IDs and keeps client metadata from the snapshot', () => {
    const dir = makeTmpDir()
    const stm = new ShortTermMemory()
    const registry = new DesktopRegistry(stm, dir)
    const dispatcher = new DesktopDispatcher(registry)
    const participant = 'coworker-dsh:d:dsh:abc123'

    const snapshot = {
      ...makeSnapshot('dsh:standard'),
      desktop_id: 'desk-dsh',
      display_name: 'DSH Workbench',
      client_kind: 'dsh',
      display_label: 'Standard Agent',
      capabilities: { approvals: true, workbench: true },
    }
    expect(dispatcher.route(envelope('desktop.actor.snapshot', snapshot), participant)).toBeNull()

    const state = registry.actors['desk-dsh:dsh:standard']
    expect(state).toBeDefined()
    expect(state?.actor_id).toBe('dsh:standard')
    expect(state?.client_kind).toBe('dsh')
    expect(state?.display_label).toBe('Standard Agent')
    expect(state?.capabilities).toEqual({ approvals: true, workbench: true })
    expect(state?.participant_id).toBe(participant)

    // `:` is not a filename character on Windows; the path segment is sanitized.
    expect(existsSync(path.join(dir, 'desk-dsh', 'dsh-standard', 'latest.json'))).toBe(true)

    const pin = stm.listPinned().find((item) => item.pin_id === 'coworker_desktop_registry')
    expect(pin?.content).toContain('dsh:standard（Standard Agent）')
    expect(pin?.content).toContain(`participant_id=${participant}`)
    // Without a label the legacy rendering is unchanged.
    expect(pin?.content).not.toContain('claude →')
  })

  it('falls back to the plain actor line when the label matches the actor ID', () => {
    const dir = makeTmpDir()
    const stm = new ShortTermMemory()
    const registry = new DesktopRegistry(stm, dir)

    const snapshot = makeSnapshot('dsh:custom-agent')
    snapshot['desktop_id'] = 'desk-dsh'
    snapshot['display_label'] = 'dsh:custom-agent'
    registry.ingestSnapshot(snapshot, 'coworker-dsh:d:dsh:def456')

    const pin = stm.listPinned().find((item) => item.pin_id === 'coworker_desktop_registry')
    expect(pin?.content).toContain('dsh:custom-agent → participant_id=')
    expect(pin?.content).not.toContain('dsh:custom-agent（dsh:custom-agent）')
  })

  it('rejects traversal, separators, malformed, and over-long actor IDs', () => {
    for (const invalid of [
      '../escape',
      'dsh/escape',
      'dsh\\escape',
      'dsh..escape',
      '',
      'Upper-Case',
      '.hidden',
      '-leading-dash',
      'a'.repeat(65),
    ]) {
      expect(isValidDesktopActorId(invalid)).toBe(false)
      const dir = makeTmpDir()
      const stm = new ShortTermMemory()
      const registry = new DesktopRegistry(stm, dir)
      registry.ingestSnapshot(makeSnapshot(invalid), 'coworker-dsh:d:dsh:bad')
      expect(registry.listActors()).toEqual([])
      expect(stm.listPinned()).toEqual([])
    }

    for (const valid of ['a', 'local', 'codex', 'claude', 'dsh:standard', 'dsh:custom-agent']) {
      expect(isValidDesktopActorId(valid)).toBe(true)
    }
    expect(isValidDesktopActorId('a'.repeat(64))).toBe(true)
    expect(isDesktopProtocolParticipant('coworker-dsh:d:dsh:x')).toBe(true)
    expect(isDesktopProtocolParticipant('coworker-desktop:d:local:x')).toBe(true)
    expect(isDesktopProtocolParticipant('ws-client-1')).toBe(false)
  })

  it('routes dynamic actor approvals and user input through the declared reply field', () => {
    const dir = makeTmpDir()
    const dispatcher = new DesktopDispatcher(new DesktopRegistry(new ShortTermMemory(), dir))
    const participant = 'coworker-dsh:d:dsh:abc123'

    const approval = dispatcher.route(
      envelope(
        'desktop.approval.requested',
        {
          actor_id: 'dsh:standard',
          actor_label: 'Standard Agent',
          request_id: 'req-dsh',
          request_id_field: 'approval_id',
          approval_id: 'appr-1',
          tool_name: 'Bash',
          input: { command: 'git status' },
        },
        { conversationId: 'dsh-thread-1' },
      ),
      participant,
    )
    expect(approval).toContain('Standard Agent')
    expect(approval).toContain('"approval_id":"appr-1"')
    expect(approval).toContain('"decision":"accept"')

    const dynamicUserInput = dispatcher.route(
      envelope(
        'desktop.user_input.requested',
        {
          actor_id: 'dsh:custom-agent',
          request_id_field: 'server_request_id',
          server_request_id: 'srv-dsh',
          tool_name: 'SomeTool',
          input: { command: 'choose' },
        },
        { conversationId: 'dsh-thread-2' },
      ),
      participant,
    )
    expect(dynamicUserInput).toContain('dsh:custom-agent')
    expect(dynamicUserInput).toContain('"server_request_id":"srv-dsh"')

    // An unknown field name is ignored instead of becoming an arbitrary JSON key.
    const unsafeField = dispatcher.route(
      envelope('desktop.approval.requested', {
        actor_id: 'dsh:standard',
        request_id: 'req-safe',
        request_id_field: '__proto__',
        tool_name: 'Read',
      }),
      participant,
    )
    expect(unsafeField).toContain('"request_id":"req-safe"')
    expect(unsafeField).not.toContain('__proto__')
  })
})
