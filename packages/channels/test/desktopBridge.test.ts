import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { configureLocale, withLocale } from '@coworker/core'
import {
  DesktopDispatcher,
  DetailStore,
  isDesktopProtocolParticipant,
  isValidDesktopActorId,
  parseDesktopEnvelope,
  renderDesktopInbound,
  type DesktopEnvelope,
} from '../src/index.js'

const PARTICIPANT = 'coworker-dsh:d:alpha:abc123'
const tempDirs: string[] = []

function makeTmpDir(prefix = 'coworker-workbench-bridge-'): string {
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

function makeDispatcher(
  dir = makeTmpDir(),
  options: ConstructorParameters<typeof DesktopDispatcher>[1] = {},
): { dispatcher: DesktopDispatcher; details: DetailStore; dir: string } {
  const details = new DetailStore(dir)
  return { dispatcher: new DesktopDispatcher(details, options), details, dir }
}

function envelope(
  type: string,
  payload: Record<string, unknown> = {},
  options: { conversationId?: string; requestId?: string; protocolVersion?: number } = {},
): DesktopEnvelope {
  return {
    protocol_version: options.protocolVersion ?? 2,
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

describe('workbench protocol helpers', () => {
  it('recognizes only coworker-dsh participants', () => {
    expect(isDesktopProtocolParticipant('coworker-dsh:d:dsh:x')).toBe(true)
    expect(isDesktopProtocolParticipant('coworker-desktop:d:local:x')).toBe(false)
    expect(isDesktopProtocolParticipant('ws-client-1')).toBe(false)
  })

  it('validates actor IDs and rejects traversal, separators, and over-long values', () => {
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
    }
    for (const valid of ['a', 'local', 'codex', 'claude', 'dsh:standard', 'dsh:custom-agent']) {
      expect(isValidDesktopActorId(valid)).toBe(true)
    }
    expect(isValidDesktopActorId('a'.repeat(64))).toBe(true)
  })
})

describe('DesktopDispatcher routing', () => {
  it('silently drops retired snapshot, unknown events, unsupported versions, and malformed frames', () => {
    const { dispatcher } = makeDispatcher()
    expect(
      dispatcher.route(
        envelope('desktop.actor.snapshot', { desktop_id: 'dsh', actor_id: 'local' }),
        PARTICIPANT,
      ),
    ).toBeNull()
    expect(
      dispatcher.route(envelope('desktop.something.new', { foo: 'bar' }), PARTICIPANT),
    ).toBeNull()

    expect(renderDesktopInbound({ not: 'an-envelope' }, PARTICIPANT, dispatcher)).toBeNull()
    expect(parseDesktopEnvelope({ type: 'desktop.error', protocol_version: 'bad' })).toBeNull()
    expect(
      dispatcher.route(
        envelope('desktop.command.result', { ok: true }, { protocolVersion: 1 }),
        PARTICIPANT,
      ),
    ).toBeNull()
    expect(
      dispatcher.route(
        envelope('desktop.command.result', { ok: true }, { protocolVersion: 99 }),
        PARTICIPANT,
      ),
    ).toBeNull()
    expect(
      dispatcher.route(
        envelope('desktop.server_request.resolved', { server_request_id: '0' }),
        PARTICIPANT,
      ),
    ).toBeNull()
  })

  it('renders errors and command rejections', () => {
    const { dispatcher } = makeDispatcher()
    const shortErr = dispatcher.route(
      envelope('desktop.error', { message: 'boom' }, { requestId: 'err-2' }),
      PARTICIPANT,
    )
    expect(shortErr).toBe('[CoWorker Desktop 错误]\n内容：boom')

    const rejected = dispatcher.route(
      envelope('desktop.command.result', { request_id: 'r-1', ok: false, error: 'denied' }),
      PARTICIPANT,
    )
    expect(rejected).toBe('[CoWorker Desktop 错误]\n内容：denied')
  })

  it('prefixes automatically returned thread events', () => {
    const { dispatcher } = makeDispatcher()
    const manual = dispatcher.route(
      envelope('desktop.thread.event', { message: 'manual reply' }),
      PARTICIPANT,
    )
    expect(manual).toBe('manual reply')

    const auto = dispatcher.route(
      envelope('desktop.thread.event', { message: 'final answer', auto_reply: true }),
      PARTICIPANT,
    )
    expect(auto).toBe('[本地会话自动回复]\nfinal answer')
  })
})

describe('desktop.command.result rendering', () => {
  it('renders project lists and folds only beyond the command threshold', () => {
    const { dispatcher } = makeDispatcher()
    const rendered = dispatcher.route(
      envelope('desktop.command.result', {
        ok: true,
        request_id: 'r-projects',
        total: 2,
        projects: [
          {
            project_id: 'coworker',
            name: 'coworker',
            path: 'D:\\Projects\\coworker',
            conversation_count: 2,
            live_count: 1,
            latest_updated_at: '2026-07-15T00:00:00Z',
          },
          {
            project_id: 'd:/projects/other',
            name: 'other',
            conversation_count: 0,
            live_count: 0,
            latest_updated_at: '2026-07-14T00:00:00Z',
          },
        ],
      }),
      PARTICIPANT,
    )!
    expect(rendered).toContain('CoWorker 工作台项目（2 个）：')
    expect(rendered).toContain(
      '- coworker · project_id=coworker · path=D:\\Projects\\coworker · 会话 2（活跃 1） · 更新于 2026-07-15T00:00:00Z',
    )
    expect(rendered).toContain('- other · project_id=d:/projects/other · 会话 0（活跃 0）')
    expect(rendered).toContain('[CoWorker 工作台异步结果] request_id=r-projects')

    const empty = dispatcher.route(
      envelope('desktop.command.result', { ok: true, request_id: 'r-empty', projects: [] }),
      PARTICIPANT,
    )!
    expect(empty).toContain('CoWorker 工作台暂无项目。')

    // A result longer than the generic 600-char fold threshold still stays inline.
    const manyProjects = Array.from({ length: 12 }, (_, index) => ({
      project_id: `project-${index}`,
      name: `project-${index}`,
      conversation_count: index,
      live_count: 0,
      latest_updated_at: `2026-07-${String(index + 1).padStart(2, '0')}T00:00:00Z`,
    }))
    const inline = dispatcher.route(
      envelope('desktop.command.result', {
        ok: true,
        request_id: 'r-inline',
        projects: manyProjects,
      }),
      PARTICIPANT,
    )!
    expect(inline.length).toBeGreaterThan(600)
    expect(inline.length).toBeLessThan(4_000)
    expect(inline).not.toContain('read_file')

    const hugeProjects = Array.from({ length: 80 }, (_, index) => ({
      project_id: `project-${index}`,
      name: `project-${index}`,
      path: `D:/Projects/project-${index}`,
      conversation_count: index,
      live_count: 0,
      latest_updated_at: `2026-07-15T00:00:00Z`,
    }))
    const folded = dispatcher.route(
      envelope('desktop.command.result', {
        ok: true,
        request_id: 'r-fold',
        projects: hugeProjects,
      }),
      PARTICIPANT,
    )!
    expect(folded).toContain('read_file')
    expect(readFileSync(detailPathFrom(folded), 'utf8')).toContain('project-79')
  })

  it('renders conversation lists, conversation reads, capabilities, agents, and status', () => {
    const { dispatcher } = makeDispatcher()
    const conversations = dispatcher.route(
      envelope('desktop.command.result', {
        ok: true,
        request_id: 'r-list',
        total: 3,
        conversations: [
          {
            conversation_id: 'session-1',
            title: 'Real session title',
            project_id: 'alpha',
            path: 'C:/work/alpha',
            mode: 'cordis',
            live: true,
            updated_at: '2026-01-02T03:04:05.000Z',
          },
        ],
      }),
      PARTICIPANT,
    )!
    expect(conversations).toContain('CoWorker 工作台会话（1/3）：')
    expect(conversations).toContain(
      '- session-1 · Real session title · project_id=alpha · path=C:/work/alpha · 模式=cordis · 活跃 · 更新于 2026-01-02T03:04:05.000Z',
    )

    const emptyConversations = dispatcher.route(
      envelope('desktop.command.result', {
        ok: true,
        request_id: 'r-list-empty',
        total: 0,
        conversations: [],
      }),
      PARTICIPANT,
    )!
    expect(emptyConversations).toContain('没有匹配的会话。')

    const read = dispatcher.route(
      envelope('desktop.command.result', {
        ok: true,
        request_id: 'r-read',
        conversation_id: 'session-1',
        title: 'T',
        project_id: 'alpha',
        path: 'C:/work/alpha',
        mode: 'cordis',
        live: true,
        message_count: 2,
        messages: [
          { role: 'user', text: 'hi' },
          { role: 'assistant', text: 'hello', timestamp: '2026-01-02T03:04:05.000Z' },
        ],
      }),
      PARTICIPANT,
    )!
    expect(read).toContain('会话 session-1 · T')
    expect(read).toContain('project_id=alpha · path=C:/work/alpha · 模式=cordis · 活跃 · 消息数=2')
    expect(read).toContain('[user] hi')
    expect(read).toContain('[assistant]（2026-01-02T03:04:05.000Z） hello')

    const capabilities = dispatcher.route(
      envelope('desktop.command.result', {
        ok: true,
        request_id: 'r-cap',
        capabilities: {
          actor_id: 'standard',
          display_name: 'Test DSH',
          local_agents: true,
          presets: [{ id: 'cordis', name: 'Cordis', description: 'cordis preset' }],
          subagents: ['codex'],
          permissions_mode: 'delegate',
          approvals_reviewer: 'coworker',
          operations: ['list_projects', 'status'],
        },
      }),
      PARTICIPANT,
    )!
    expect(capabilities).toContain('CoWorker 工作台能力：Test DSH（actor_id=standard）')
    expect(capabilities).toContain('本地代理=true · 权限模式=delegate · 审批审查者=coworker')
    expect(capabilities).toContain('预设：cordis — Cordis：cordis preset')
    expect(capabilities).toContain('子代理：codex')
    expect(capabilities).toContain('支持操作：list_projects, status')

    const started = dispatcher.route(
      envelope('desktop.command.result', {
        ok: true,
        request_id: 'r-start',
        session_id: 'session-9',
        agent_id: 'agent-9',
        preset: 'cordis',
        created: true,
      }),
      PARTICIPANT,
    )!
    expect(started).toContain(
      '本地会话已创建：session_id=session-9 · agent_id=agent-9 · preset=cordis',
    )

    const resumed = dispatcher.route(
      envelope('desktop.command.result', {
        ok: true,
        request_id: 'r-resume',
        session_id: 'session-9',
        agent_id: 'agent-9',
        resumed: true,
        live_reused: true,
      }),
      PARTICIPANT,
    )!
    expect(resumed).toContain('本地会话已继续：session_id=session-9 · agent_id=agent-9')
    expect(resumed).toContain('live_reused=true')

    const cancelled = dispatcher.route(
      envelope('desktop.command.result', {
        ok: true,
        request_id: 'r-cancel',
        session_id: 'session-9',
        cancelled: true,
      }),
      PARTICIPANT,
    )!
    expect(cancelled).toContain('本地会话已取消：session_id=session-9 · cancelled=true')

    const status = dispatcher.route(
      envelope('desktop.command.result', {
        ok: true,
        request_id: 'r-status',
        status: { online: true, live_session_count: 2 },
      }),
      PARTICIPANT,
    )!
    expect(status).toContain('CoWorker 工作台状态：')
    expect(status).toContain('"live_session_count": 2')
  })

  it('renders generic substantive payloads and hides pure acknowledgements', () => {
    const { dispatcher } = makeDispatcher()
    const generic = dispatcher.route(
      envelope('desktop.command.result', {
        ok: true,
        request_id: 'r-generic',
        answer: 'forty-two',
      }),
      PARTICIPANT,
    )!
    expect(generic).toContain('[CoWorker 工作台异步结果] request_id=r-generic')
    expect(generic).toContain('"answer": "forty-two"')

    expect(
      dispatcher.route(
        envelope('desktop.command.result', { ok: true, request_id: 'r-ack' }),
        PARTICIPANT,
      ),
    ).toBeNull()
    expect(
      dispatcher.route(
        envelope('desktop.command.result', {
          ok: true,
          request_id: 'r-decision',
          decision: 'accept',
        }),
        PARTICIPANT,
      ),
    ).toBeNull()
    expect(
      dispatcher.route(
        envelope('desktop.command.result', {
          ok: true,
          request_id: 'r-answered',
          answered: true,
        }),
        PARTICIPANT,
      ),
    ).toBeNull()
  })

  it('returns the rendered result to a synchronous waiter and hides it from the inbox', () => {
    const seen: Array<Record<string, unknown>> = []
    const { dispatcher } = makeDispatcher(makeTmpDir(), {
      onCommandResult: (event) => {
        seen.push({ ...event })
        return event.request_id === 'r-sync'
      },
    })
    const result = dispatcher.route(
      envelope(
        'desktop.command.result',
        { ok: true, request_id: 'r-sync', conversations: [] },
        { conversationId: 'session-3' },
      ),
      PARTICIPANT,
    )
    expect(result).toBeNull()
    expect(seen).toHaveLength(1)
    expect(seen[0]).toMatchObject({
      request_id: 'r-sync',
      participant_id: PARTICIPANT,
      conversation_id: 'session-3',
      ok: true,
    })
    expect(String(seen[0]!['rendered'])).toContain('没有匹配的会话。')

    // A rejected command also reaches the waiter with ok=false.
    const rejected = dispatcher.route(
      envelope('desktop.command.result', {
        ok: false,
        request_id: 'r-sync-fail',
        error: 'nope',
      }),
      PARTICIPANT,
    )
    expect(rejected).toContain('nope')
    expect(seen[1]).toMatchObject({ ok: false })
  })

  it('renders the English locale with the same semantics', () => {
    const { dispatcher } = makeDispatcher()
    withLocale('en', () => {
      const rendered = dispatcher.route(
        envelope('desktop.command.result', {
          ok: true,
          request_id: 'r-en',
          projects: [
            {
              project_id: 'coworker',
              name: 'coworker',
              conversation_count: 1,
              live_count: 1,
              latest_updated_at: '2026-07-15T00:00:00Z',
            },
          ],
        }),
        PARTICIPANT,
      )!
      expect(rendered).toContain('CoWorker workbench projects (1):')
      expect(rendered).toContain('conversations 1 (live 1)')
      expect(rendered).toContain('[CoWorker workbench async result] request_id=r-en')

      const approval = dispatcher.route(
        envelope(
          'desktop.approval.requested',
          {
            actor_id: 'dsh:standard',
            actor_label: 'Standard Agent',
            request_id: 'req-en',
            tool_name: 'Bash',
            input: { command: 'ls' },
          },
          { conversationId: 'sess-en' },
        ),
        PARTICIPANT,
      )!
      expect(approval).toContain('[CoWorker Desktop approval request]')
      expect(approval).toContain('Source: Standard Agent')
    })
  })
})

describe('approval and user-input templates', () => {
  it('resolves every actor uniformly through the declared reply field', () => {
    const { dispatcher } = makeDispatcher()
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
      PARTICIPANT,
    )!
    expect(approval).toContain('Standard Agent')
    expect(approval).toContain('"approval_id":"appr-1"')
    expect(approval).toContain('"decision":"accept"')
    expect(approval).toContain('dsh-thread-1')

    // Without actor metadata the label falls back to DSH and request_id is used.
    const fallback = dispatcher.route(
      envelope(
        'desktop.approval.requested',
        {
          server_request_id: 'srv-123',
          method: 'item/permissions/requestApproval',
          params: { command: 'git push' },
        },
        { conversationId: 'thread-1' },
      ),
      PARTICIPANT,
    )!
    expect(fallback).toContain('DSH')
    expect(fallback).toContain('"request_id":"srv-123"')
    expect(fallback).toContain('permissions response')

    const userInput = dispatcher.route(
      envelope(
        'desktop.user_input.requested',
        {
          actor_id: 'dsh:custom-agent',
          request_id_field: 'user_input_request_id',
          user_input_request_id: 'q-1',
          session_id: 'session-1',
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
    )!
    expect(userInput).toContain('提问请求')
    expect(userInput).toContain('Which database should we use?')
    expect(userInput).toContain('JSON')
    expect(userInput).toContain('"user_input_request_id":"q-1"')
    expect(userInput).toContain('answers')

    // An unknown field name is ignored instead of becoming an arbitrary JSON key.
    const unsafeField = dispatcher.route(
      envelope('desktop.approval.requested', {
        actor_id: 'dsh:standard',
        request_id: 'req-safe',
        request_id_field: '__proto__',
        tool_name: 'Read',
      }),
      PARTICIPANT,
    )!
    expect(unsafeField).toContain('"request_id":"req-safe"')
    expect(unsafeField).not.toContain('__proto__')
  })
})

describe('detail folding', () => {
  it('folds long errors, question descriptions, and thread events, then prunes old/excess files', () => {
    const { dispatcher } = makeDispatcher()
    const longErrMsg = 'boom-'.repeat(200)
    const foldedErr = dispatcher.route(
      envelope('desktop.error', { message: longErrMsg }, { requestId: 'err-1' }),
      PARTICIPANT,
    )!
    expect(foldedErr).toContain('read_file')
    expect(foldedErr).not.toContain(longErrMsg)
    expect(readFileSync(detailPathFrom(foldedErr), 'utf8')).toContain(longErrMsg)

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
          actor_id: 'dsh:standard',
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
  })

  it('keeps the detail store layout and pruning behavior', () => {
    const dirAge = makeTmpDir('coworker-detail-age-')
    const storeAge = new DetailStore(dirAge)
    const fresh = storeAge.writeDetail('fresh', 'fresh content')
    const stale = storeAge.writeDetail('stale', 'stale content')
    expect(fresh).toBe(path.join(dirAge, 'detail', 'fresh.txt'))
    const oldSec = Math.floor((Date.now() - 8 * 24 * 3600 * 1000) / 1000)
    utimesSync(stale, oldSec, oldSec)
    storeAge.prune()
    expect(existsSync(fresh)).toBe(true)
    expect(existsSync(stale)).toBe(false)

    const dirCount = makeTmpDir('coworker-detail-count-')
    const writer = new DetailStore(dirCount, { maxFiles: 10 })
    const paths = ['k0', 'k1', 'k2', 'k3'].map((k) => writer.writeDetail(k, k))
    const sameSec = Math.floor(Date.now() / 1000) - 5
    for (const p of paths) {
      utimesSync(p, sameSec, sameSec)
    }
    const counter = new DetailStore(dirCount, { maxFiles: 2 })
    counter.prune()
    const surviving = paths.filter((p) => existsSync(p)).map((p) => path.basename(p))
    expect(surviving).toEqual(['k2.txt', 'k3.txt'])
  })
})
