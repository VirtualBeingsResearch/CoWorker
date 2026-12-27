import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { readAdminStyles } from './helpers/readAdminStyles.mjs'

import {
  defaultTelegramDisplayName,
  generateTelegramInstanceId,
  TELEGRAM_INSTANCE_ID_PATTERN,
} from '../src/admin/settings/telegramInstanceId.ts'

const styles = await readAdminStyles()
const panel = await readFile(
  new URL('../src/admin/settings/panels/TelegramSettingsPanel.tsx', import.meta.url),
  'utf8',
)

test('uses the shared Drawer and Field/Input controls for Telegram fields', () => {
  assert.match(panel, /<Drawer\b/)
  assert.ok((panel.match(/<Field\b/g)?.length ?? 0) >= 6)
  assert.match(panel, /<SecretInput\b/)
  assert.match(panel, /<Switch\b/)
  assert.match(styles, /\.telegram-settings\s*\{[^}]*margin-top:\s*14px;/)
})

test('explains when local Bot API Server mode is appropriate', () => {
  assert.match(panel, /自托管机器人 API 服务器/)
  assert.doesNotMatch(panel, /Bot API/)
  assert.match(panel, /--local/)
  assert.match(panel, /共享文件路径/)
})

test('prefills a valid four-character Telegram instance ID', () => {
  const generated = generateTelegramInstanceId([])

  assert.equal(generated.length, 4)
  assert.match(generated, TELEGRAM_INSTANCE_ID_PATTERN)
  assert.match(panel, /useState\(\s*\(\) => generateTelegramInstanceId/)
  assert.match(panel, /setInstanceId\(event\.target\.value\)/)
})

test('avoids configured Telegram instance IDs even after random collisions', () => {
  assert.equal(
    generateTelegramInstanceId(['aaaa'], () => 0),
    'aaab',
  )
})

test('derives an editable default display name from the instance ID', () => {
  assert.equal(defaultTelegramDisplayName('k7m2'), 'Telegram k7m2')
  // The drawer prefills (created) and falls back (applied) with the derived name.
  assert.match(panel, /defaultTelegramDisplayName\(generated\)/)
  assert.match(panel, /defaultTelegramDisplayName\(targetId\)/)
})
