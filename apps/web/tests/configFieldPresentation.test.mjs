import assert from 'node:assert/strict'
import test from 'node:test'

import { lookupCoreValue } from './helpers/i18nTestCatalog.mjs'
import { configFieldPresentation } from '../src/admin/settings/configFieldPresentation.ts'

test('uses the same bounded number metadata for every configuration surface', () => {
  assert.deepEqual(configFieldPresentation('api.port'), {
    editor: 'default',
    minimum: 1,
    maximum: 65_535,
    step: 1,
    defaultValue: 8000,
  })
  assert.deepEqual(configFieldPresentation('memory.compress_ratio'), {
    editor: 'default',
    minimum: 0,
    maximum: 1,
    step: 0.01,
    hint: 'settings.share_of_the_window_kept_after_compression',
    defaultValue: 0.3,
  })
  assert.equal(
    lookupCoreValue('zh-CN', configFieldPresentation('memory.compress_ratio').hint),
    '压缩后上下文保留为窗口容量的比例；越小压缩越激进，也更频繁地触发摘要。',
  )
})

test('describes active and passive idle timing without duplicating renderer logic', () => {
  assert.match(
    lookupCoreValue('zh-CN', configFieldPresentation('agent.idle_sleep_seconds').hint),
    /主动模式/,
  )
  assert.match(
    lookupCoreValue(
      'zh-CN',
      configFieldPresentation('agent.idle_sleep_seconds', { passiveMode: true }).hint,
    ),
    /Passive 模式/,
  )
})

test('selects structured editors for list-like settings', () => {
  assert.equal(configFieldPresentation('llm.fallbacks').editor, 'fallback-list')
  assert.equal(configFieldPresentation('api.cors_origins').editor, 'cors-list')
  assert.equal(
    configFieldPresentation('agent.bubble_handoff_transparency_participant_matches').editor,
    'participant-list',
  )
  assert.equal(
    configFieldPresentation('agent.bubble_handoff_transparency_stream_transports').editor,
    'transport-list',
  )
})

test('describes channel processing placeholders in Chinese source copy', () => {
  assert.match(
    lookupCoreValue('zh-CN', configFieldPresentation('agent.channel_progress_enabled').hint),
    /处理中提示/,
  )
  assert.match(
    lookupCoreValue(
      'zh-CN',
      configFieldPresentation('agent.channel_progress_reply_reminder_seconds').hint,
    ),
    /催促/,
  )
  assert.match(
    lookupCoreValue(
      'zh-CN',
      configFieldPresentation('agent.channel_progress_timeout_seconds').hint,
    ),
    /超时|结束/,
  )
})

test('exposes built-in defaults across core settings sections for default labels', () => {
  assert.equal(configFieldPresentation('agent.code_hard_timeout').defaultValue, 300)
  assert.equal(configFieldPresentation('agent.bubble_thinking').defaultValue, true)
  assert.equal(configFieldPresentation('memory.compress_ratio').defaultValue, 0.3)
  assert.equal(configFieldPresentation('llm.max_tokens').defaultValue, 8192)
  assert.equal(configFieldPresentation('api.compat_timeout_seconds').defaultValue, 180)
})
