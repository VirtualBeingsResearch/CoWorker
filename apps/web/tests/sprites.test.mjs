import assert from 'node:assert/strict'
import test from 'node:test'

import { lookupCoreValue } from './helpers/i18nTestCatalog.mjs'
import {
  SPRITE_BUBBLE_STATUS_LABEL,
  SPRITE_ERROR_TEXT,
  SPRITE_LOG_TYPE_LABEL,
  SPRITE_PROMPT_VARIABLE_DESCRIPTIONS,
  SPRITE_TASK_STATUS_LABEL,
  sortSprites,
  spriteActiveCount,
  spriteApiPath,
  spriteIsPromotable,
  spriteMatchesQuery,
  spriteMessageText,
  spriteModelLabel,
  spriteParticipantAddress,
  spriteParticipantChannel,
  spriteParticipantGrant,
  spriteStatus,
  spriteStatusCounts,
  spriteStatusLabel,
} from '../src/admin/sprites.ts'

const manifest = {
  id: 'spr_atlas',
  name: 'Atlas',
  name_meaning: 'holds the sky',
  role: 'Keeps records',
  status: 'active',
  system_prompt_overlay: '',
  prompt_template: '',
  bound_participants: [],
  provider: '',
  model: '',
  thinking_effort: null,
  palaces: [],
  workspace_path: '/workspace/demo',
  authorized_participants: [],
  promoted_from_bubble_id: null,
  allow_tick: false,
  enable_periodic_subconscious: false,
  created_at: '2026-01-01T00:00:00.000Z',
  updated_at: '2026-01-01T00:00:00.000Z',
  archived_at: null,
}

function runtime(overrides = {}) {
  return {
    status: 'active',
    loaded: true,
    sleeping: false,
    active_bubbles: 0,
    task_count: 0,
    alarm_count: 0,
    short_term_messages: 0,
    memory_tree_nodes: 0,
    cycle_count: 0,
    current_provider: 'mock',
    current_model: 'm1',
    ...overrides,
  }
}

test('maps manifest and runtime state to one status', () => {
  assert.equal(spriteStatus({ manifest, runtime: runtime() }), 'active')
  assert.equal(
    spriteStatus({ manifest, runtime: runtime({ status: 'sleeping', sleeping: true }) }),
    'sleeping',
  )
  assert.equal(
    spriteStatus({
      manifest: { ...manifest, status: 'archived', archived_at: '2026-01-02T00:00:00.000Z' },
      runtime: runtime({ status: 'archived', loaded: false, sleeping: false }),
    }),
    'archived',
  )
  assert.equal(spriteStatusLabel('active'), 'common.active')
  assert.equal(spriteStatusLabel('sleeping'), 'common.sleeping')
  assert.equal(spriteStatusLabel('archived'), 'common.archived')
})

test('shows the effective model and inherited fallback', () => {
  assert.equal(spriteModelLabel({ manifest, runtime: runtime() }), 'mock/m1')
  assert.equal(
    spriteModelLabel({
      manifest: { ...manifest, provider: 'anthropic', model: 'claude-demo' },
      runtime: runtime({ current_provider: '', current_model: '' }),
    }),
    'anthropic/claude-demo',
  )
  assert.equal(
    spriteModelLabel({
      manifest: { ...manifest, provider: '', model: '' },
      runtime: runtime({ current_provider: '', current_model: '' }),
    }),
    '—',
  )
})

test('offers promotion only for ordinary non-terminal bubbles', () => {
  assert.equal(spriteIsPromotable({ status: 'running' }), true)
  assert.equal(spriteIsPromotable({ status: 'done' }), true)
  assert.equal(spriteIsPromotable({ status: 'cancelled' }), false)
  assert.equal(spriteIsPromotable({ status: 'promoted', promoted_sprite_id: 'spr_x' }), false)
  assert.equal(spriteIsPromotable({ status: 'done', promoted_sprite_id: 'spr_x' }), false)
  assert.equal(spriteIsPromotable({ status: 'done', mode: 'explore' }), false)
})

test('encodes sprite ids for the admin API', () => {
  assert.equal(spriteApiPath('spr_atlas'), '/api/admin/sprites/spr_atlas')
  assert.equal(
    spriteApiPath('spr_atlas', '/logs?limit=5'),
    '/api/admin/sprites/spr_atlas/logs?limit=5',
  )
  assert.match(spriteApiPath('spr a/b'), /spr%20a%2Fb/)
})

test('validates external participants without accepting host control addresses', () => {
  assert.equal(spriteParticipantGrant('  wecom:group:proj1 '), 'wecom:group:proj1')
  assert.equal(spriteParticipantGrant('wecom:group:*'), 'wecom:group:*')
  assert.equal(spriteParticipantGrant('openai:control'), null)
  assert.equal(spriteParticipantGrant('Weixin:Control'), null)
  assert.equal(spriteParticipantGrant('   '), null)
})

test('splits a participant into a channel badge and the address after it', () => {
  const wecom = 'wecom:t42n:group:wrZ9BGRgAAPKN1VKVXUVfyjvwUEnyUZw'
  assert.equal(spriteParticipantChannel(wecom), 'wecom')
  assert.equal(spriteParticipantAddress(wecom), 't42n:group:wrZ9BGRgAAPKN1VKVXUVfyjvwUEnyUZw')
  assert.equal(spriteParticipantChannel('  tg:default:8905877830  '), 'tg')
  assert.equal(spriteParticipantAddress('tg:default:8905877830'), 'default:8905877830')
  // An address without a channel prefix stays whole and has no badge.
  assert.equal(spriteParticipantChannel('user@example.com'), '')
  assert.equal(spriteParticipantAddress('user@example.com'), 'user@example.com')
  assert.equal(spriteParticipantChannel(':hidden'), '')
  assert.equal(spriteParticipantAddress(':hidden'), ':hidden')
})

test('counts non-archived sprites and flattens message content', () => {
  const items = [
    { manifest, runtime: runtime() },
    {
      manifest: { ...manifest, id: 'spr_sleep' },
      runtime: runtime({ status: 'sleeping', sleeping: true }),
    },
    {
      manifest: { ...manifest, id: 'spr_old', status: 'archived' },
      runtime: runtime({ status: 'archived' }),
    },
  ]
  assert.equal(spriteActiveCount(items), 2)
  assert.deepEqual(spriteStatusCounts(items), { active: 1, sleeping: 1, archived: 1 })
  assert.deepEqual(spriteStatusCounts([]), { active: 0, sleeping: 0, archived: 0 })
  assert.equal(spriteMessageText('plain'), 'plain')
  assert.equal(
    spriteMessageText([
      { type: 'text', text: 'one' },
      { type: 'text', text: 'two' },
    ]),
    'one\ntwo',
  )
  assert.equal(spriteMessageText({ ok: true }), '{"ok":true}')
  assert.equal(spriteMessageText(null), '')
})

test('orders the directory active, sleeping, archived, newest change first', () => {
  const items = [
    {
      manifest: {
        ...manifest,
        id: 'spr_archived',
        status: 'archived',
        updated_at: '2026-03-01T00:00:00.000Z',
      },
      runtime: runtime({ status: 'archived' }),
    },
    {
      manifest: { ...manifest, id: 'spr_older', updated_at: '2026-01-01T00:00:00.000Z' },
      runtime: runtime(),
    },
    {
      manifest: { ...manifest, id: 'spr_newer', updated_at: '2026-02-01T00:00:00.000Z' },
      runtime: runtime(),
    },
    {
      manifest: { ...manifest, id: 'spr_sleep', updated_at: '2026-04-01T00:00:00.000Z' },
      runtime: runtime({ status: 'sleeping', sleeping: true }),
    },
  ]
  assert.deepEqual(
    sortSprites(items).map((item) => item.manifest.id),
    ['spr_newer', 'spr_older', 'spr_sleep', 'spr_archived'],
  )
  // The input is not reordered in place.
  assert.equal(items[0].manifest.id, 'spr_archived')
})

test('searches a sprite by its name, meaning, or role', () => {
  const item = { manifest, runtime: runtime() }
  assert.equal(spriteMatchesQuery(item, ''), true)
  assert.equal(spriteMatchesQuery(item, 'atl'), true)
  assert.equal(spriteMatchesQuery(item, 'SKY'), true)
  assert.equal(spriteMatchesQuery(item, 'records'), true)
  assert.equal(spriteMatchesQuery(item, 'nothing'), false)
})

test('names every status of a task, bubble, and log', () => {
  for (const status of ['pending', 'in_progress', 'completed', 'cancelled']) {
    assert.ok(SPRITE_TASK_STATUS_LABEL[status], `task status ${status}`)
  }
  for (const status of [
    'running',
    'waiting',
    'done',
    'error',
    'cancelled',
    'timeout',
    'interrupted',
    'promoted',
  ]) {
    assert.ok(SPRITE_BUBBLE_STATUS_LABEL[status], `bubble status ${status}`)
  }
  for (const type of [
    'message_in',
    'thinking_start',
    'llm_response',
    'tool_call',
    'tool_result',
    'system_prompt',
    'memory_compression',
  ]) {
    assert.ok(SPRITE_LOG_TYPE_LABEL[type], `log type ${type}`)
  }
  // Every template variable the server offers has a description.
  for (const variable of [
    'OVERLAY',
    'IDENTITY',
    'PARTNERSHIP',
    'GUIDELINES',
    'AUTHORIZATION',
    'THINKING',
    'ENVIRONMENT',
    'LANGUAGE_POLICY',
    'CHANNELS',
    'SKILLS',
    'PALACES',
  ]) {
    assert.ok(SPRITE_PROMPT_VARIABLE_DESCRIPTIONS[variable], `variable ${variable}`)
  }
})

test('words every refusal the server names by code', () => {
  for (const code of [
    'sprite.name_required',
    'sprite.name_too_long',
    'sprite.name_taken',
    'sprite.name_is_host',
    'sprite.name_reserved',
    'sprite.prompt_template_invalid',
    'sprite.transfer_participant_required',
    'sprite.transfer_forbidden_address',
    'sprite.transfer_archived',
    'sprite.transfer_bubble_owns',
    'sprite.transfer_other_sprite',
    'sprite.max_active',
    'sprite.provider_unknown',
    'sprite.not_found',
    'sprite.already_exists',
    'sprite.messaging.archived',
    'sprite.messaging.not_loaded',
    'api.admin.sprite_capacity',
    'api.admin.sprite_archived',
    'api.admin.sprite_authorize_control',
    'api.admin.sprite_not_loaded',
  ]) {
    assert.ok(SPRITE_ERROR_TEXT[code], `code ${code}`)
  }
  // The parameters the server sends are the ones the wording interpolates.
  assert.match(
    lookupCoreValue('zh-CN', SPRITE_ERROR_TEXT['sprite.name_taken']) ?? '',
    /\{\{name\}\}/,
  )
  assert.match(
    lookupCoreValue('zh-CN', SPRITE_ERROR_TEXT['sprite.name_taken']) ?? '',
    /\{\{names\}\}/,
  )
  assert.match(
    lookupCoreValue('zh-CN', SPRITE_ERROR_TEXT['sprite.transfer_bubble_owns']) ?? '',
    /\{\{bubble\}\}/,
  )
})
