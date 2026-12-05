import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  ConcurrencyHintTracker,
  ContextBudgetMonitor,
  Identity,
  InboxWatcher,
  PersonStore,
  relayRouteAllowed,
  resolveRelayRequestUrl,
  ShortTermMemory,
  SystemPromptBuilder,
} from '../src/index.js'

const tempDirs: string[] = []
afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('@coworker/core edge cases', () => {
  it('detects multi-conversation concurrency spikes with window expiry and cooldown', () => {
    let now = 1000
    const tracker = new ConcurrencyHintTracker({
      windowSeconds: 60,
      threshold: 2,
      cooldownSeconds: 120,
      clock: () => now,
    })

    // Internal sources are ignored
    expect(
      tracker.observe([
        { participant_id: 'system', content: 'tick', source: 'alarm' },
        { participant_id: 'tg:1', content: 'hi', source: 'telegram', conversation_id: 'c1' },
      ]),
    ).toBeNull()

    // Second distinct external conversation triggers rising-edge hint
    expect(
      tracker.observe([
        { participant_id: 'tg:2', content: 'yo', source: 'telegram', conversation_id: 'c2' },
      ]),
    ).toEqual({ count: 2 })

    // Cooldown suppresses repeated hints even after dropping below & rising again
    now = 1070
    expect(
      tracker.observe([
        { participant_id: 'tg:3', content: 'hey', source: 'telegram', conversation_id: 'c3' },
      ]),
    ).toBeNull()

    // Advance past cooldown and window, re-trigger with 2 fresh conversations
    now = 1200
    expect(
      tracker.observe([
        { participant_id: 'tg:4', content: 'a', source: 'telegram', conversation_id: 'c4' },
      ]),
    ).toBeNull()
    expect(
      tracker.observe([
        { participant_id: 'tg:5', content: 'b', source: 'telegram', conversation_id: 'c5' },
      ]),
    ).toEqual({ count: 2 })
  })

  it('emits non-waking context_budget notice when authored tokens cross threshold', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'coworker-budget-'))
    tempDirs.push(dir)
    const stm = new ShortTermMemory(undefined, { maxTokens: 1000 })
    const identity = new Identity(path.join(dir, 'id'))
    const promptBuilder = new SystemPromptBuilder({
      identity,
      thinkingPath: path.join(dir, 'thinking.md'),
    })
    const inbox = new InboxWatcher()
    const monitor = new ContextBudgetMonitor(stm, promptBuilder, inbox, { threshold: 0.19 })

    // System-managed pins are excluded from model_authored_tokens
    stm.pin('sys_pin', 'System', 'x'.repeat(2000), { systemManaged: true })
    monitor.onCycle()
    expect(monitor.snapshot?.over_budget).toBe(false)
    expect(inbox.size).toBe(0)

    // User pin pushes over threshold on next compress generation.
    // One unbroken 1200-character run is 200 tokens (6 per token): 20% of 1000.
    stm.pin('user_pin', 'Rules', 'y'.repeat(1200), { systemManaged: false })
    ;(stm as unknown as { _compressGeneration: number })._compressGeneration += 1
    monitor.onCycle()
    expect(monitor.snapshot?.over_budget).toBe(true)
    expect(inbox.size).toBe(1)
  })

  it('enforces Relay route allowlist and blocks path traversal segments', () => {
    expect(relayRouteAllowed('GET', '/status')).toBe(true)
    expect(relayRouteAllowed('POST', '/messages')).toBe(true)
    expect(relayRouteAllowed('GET', '/v1/models')).toBe(true)
    expect(relayRouteAllowed('POST', '/v1/chat/completions')).toBe(true)
    expect(relayRouteAllowed('POST', '/api/communicate/register')).toBe(true)
    expect(relayRouteAllowed('DELETE', '/api/communicate/register/reg_1')).toBe(true)
    expect(relayRouteAllowed('GET', '/sse/client-1')).toBe(true)
    // The removed desktop-update distribution API is no longer exposed through Relay.
    expect(relayRouteAllowed('GET', '/api/desktop-updates/darwin/aarch64/0.4.9')).toBe(false)
    expect(relayRouteAllowed('GET', '/api/desktop-updates/assets/0.4.9/app.dmg')).toBe(false)

    // Desktop/Workbench read and room routes.
    expect(relayRouteAllowed('GET', '/profile')).toBe(true)
    expect(relayRouteAllowed('GET', '/api/chat/sprites')).toBe(true)
    expect(relayRouteAllowed('GET', '/api/rooms')).toBe(true)
    expect(relayRouteAllowed('POST', '/api/rooms')).toBe(true)
    expect(relayRouteAllowed('GET', '/api/rooms/room-1')).toBe(true)
    expect(relayRouteAllowed('PATCH', '/api/rooms/room-1')).toBe(true)
    expect(relayRouteAllowed('DELETE', '/api/rooms/room-1')).toBe(true)
    expect(relayRouteAllowed('GET', '/api/rooms/room-1/messages')).toBe(true)
    expect(relayRouteAllowed('POST', '/api/rooms/room-1/messages')).toBe(true)
    expect(relayRouteAllowed('GET', '/api/mailbox/unread')).toBe(true)
    expect(relayRouteAllowed('GET', '/api/attention/snapshot')).toBe(true)

    expect(relayRouteAllowed('GET', '/api/admin/config')).toBe(false)
    expect(relayRouteAllowed('POST', '/api/admin/restart')).toBe(false)
    expect(relayRouteAllowed('GET', '/api/desktop-updates/assets/../0.4.9/app.dmg')).toBe(false)
    expect(relayRouteAllowed('GET', '/sse/a%2Fb')).toBe(false)
    // Attention policy is a configuration write and stays local.
    expect(relayRouteAllowed('POST', '/api/attention/policy')).toBe(false)
    expect(relayRouteAllowed('PUT', '/api/attention/policy')).toBe(false)
    // Room methods are constrained per route.
    expect(relayRouteAllowed('POST', '/api/rooms/room-1')).toBe(false)
    expect(relayRouteAllowed('PUT', '/api/rooms/room-1')).toBe(false)
    expect(relayRouteAllowed('DELETE', '/api/rooms/room-1/messages')).toBe(false)
    // Path traversal is rejected on every room route.
    expect(relayRouteAllowed('GET', '/api/rooms/..')).toBe(false)
    expect(relayRouteAllowed('GET', '/api/rooms/../messages')).toBe(false)
    expect(relayRouteAllowed('GET', '/api/rooms/room-1/../../messages')).toBe(false)
    expect(relayRouteAllowed('GET', '/api/rooms/%2e%2e')).toBe(false)
    expect(relayRouteAllowed('GET', '/api/rooms/room-1/messages/extra')).toBe(false)
  })

  it('binds the claimed Relay path to the exact dispatch URL, preserving its query', () => {
    const path = '/api/rooms/room-1/search'
    const target = `${path}?q=a%2Fb&tag=one&tag=two`
    const url = resolveRelayRequestUrl('GET', path, target)
    expect(url?.href).toBe(`http://127.0.0.1${target}`)
    expect(resolveRelayRequestUrl('GET', path)?.pathname).toBe(path)
    // Even two separately permitted routes must agree.
    expect(resolveRelayRequestUrl('GET', '/status', '/profile')).toBeNull()
    for (const other of [
      '/./status',
      '//status',
      'http://example.test/status',
      '/status#',
      '/status\t',
    ]) {
      expect(resolveRelayRequestUrl('GET', '/status', other), other).toBeNull()
    }
    expect(resolveRelayRequestUrl('GET', '/api/admin/config')).toBeNull()
  })

  it('exposes only the exact methods and shapes of Relay room subroutes', () => {
    const room = '/api/rooms/room-1/'
    const methods = ['GET', 'HEAD', 'POST', 'PATCH', 'PUT', 'DELETE']
    const routes: Record<string, string[]> = {
      announcement: ['PUT', 'DELETE'],
      board: ['GET', 'POST'],
      'board/item-1': ['DELETE'],
      forward: ['POST'],
      read: ['POST'],
      typing: ['POST'],
      search: ['GET'],
      'read-receipts': ['GET'],
      operations: ['GET'],
      analytics: ['GET'],
      'messages/msg-1': ['PATCH'],
      'messages/msg-1/recall': ['POST'],
      'messages/msg-1/reactions': ['POST'],
      'members/invite': ['POST'],
      'members/member-1/kick': ['POST'],
      'members/member-1/role': ['PATCH'],
      attachments: [],
      'attachments/init': ['POST'],
      'attachments/prune': ['POST'],
      'attachments/upload-1/chunk': ['PUT'],
      'attachments/upload-1/complete': ['POST'],
      'attachments/file-1': ['GET', 'HEAD'],
    }
    for (const [resource, allowed] of Object.entries(routes)) {
      for (const method of methods) {
        expect(relayRouteAllowed(method, room + resource), `${method} ${resource}`).toBe(
          allowed.includes(method),
        )
        if (resource !== 'board' && resource !== 'attachments') {
          expect(
            relayRouteAllowed(method, room + resource + '/extra'),
            `${method} ${resource}/extra`,
          ).toBe(false)
        }
      }
    }
  })

  it('accepts actor ID colons but rejects ambiguous segments in Relay parameters', () => {
    for (const [method, pattern] of [
      ['GET', '/sse/{id}'],
      ['DELETE', '/api/communicate/register/{id}'],
      ['POST', '/api/peer/invites/{id}/accept'],
      ['GET', '/api/rooms/{id}/analytics'],
      ['DELETE', '/api/rooms/room-1/board/{id}'],
      ['POST', '/api/rooms/room-1/messages/{id}/recall'],
      ['PATCH', '/api/rooms/room-1/members/{id}/role'],
      ['HEAD', '/api/rooms/room-1/attachments/{id}'],
      ['PUT', '/api/rooms/room-1/attachments/{id}/chunk'],
    ] as const) {
      for (const id of [
        '',
        '.',
        '..',
        '%2e',
        '%2F',
        '%252F',
        '%5c',
        'a\\b',
        'a?b',
        'a#b',
        'a\nb',
      ]) {
        const path = pattern.replace('{id}', id)
        expect(relayRouteAllowed(method, path), path).toBe(false)
        expect(resolveRelayRequestUrl(method, path), path).toBeNull()
      }
    }
    for (const id of ['actor:main', 'actor%3Amain']) {
      expect(resolveRelayRequestUrl('GET', `/sse/${id}`)?.pathname).toBe(`/sse/${id}`)
      expect(relayRouteAllowed('PATCH', `/api/rooms/room-1/members/${id}/role`)).toBe(true)
    }
    expect(relayRouteAllowed('GET', '/api/rooms/room%3A1')).toBe(false)
  })

  it('creates, binds, merges, and persists PersonStore records cleanly', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'coworker-persons-'))
    tempDirs.push(dir)
    const filePath = path.join(dir, 'persons.json')
    const store = new PersonStore(filePath)

    const { person: p1 } = store.bind({
      participantId: 'tg:default:101',
      name: 'Alice',
      note: 'Likes concise updates',
    })
    const { person: p2 } = store.bind({
      participantId: 'wecom:corp:single:alice',
      note: 'Works in Beijing',
    })
    expect(store.findByParticipant('tg:default:101')?.person_id).toBe(p1.person_id)

    const merged = store.merge(p1.person_id, p2.person_id)
    expect(merged?.display_name).toBe('Alice')
    expect(merged?.aliases).toHaveLength(2)
    expect(merged?.notes).toEqual(['Likes concise updates', 'Works in Beijing'])
    expect(store.get(p2.person_id)).toBeNull()

    const reloaded = new PersonStore(filePath)
    expect(reloaded.findByParticipant('wecom:corp:single:alice')?.person_id).toBe(p1.person_id)
  })
})
