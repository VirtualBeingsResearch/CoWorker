import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

import {
  attentionOwnerPath,
  buildChannelModeRequest,
  buildFocusRequest,
  buildLockRequest,
  normalizeMaxAutoHops,
} from '../src/admin/attention/model.ts'
import { ENGLISH_PHRASES } from '../src/i18n/catalog.ts'

const read = (path) => readFile(new URL(path, import.meta.url), 'utf8')

test('attention helpers build exact admin policy requests and treat zero hops as unlimited', () => {
  assert.equal(normalizeMaxAutoHops(0), 0)
  assert.equal(normalizeMaxAutoHops('2'), 2)
  assert.equal(
    attentionOwnerPath('sprite:spr_atlas', 'policy'),
    '/api/admin/attention/sprite%3Aspr_atlas/policy',
  )
  assert.deepEqual(buildLockRequest(' room:one ', 'badge', ' human lock '), {
    channel_key: 'room:one',
    mode: 'badge',
    reason: 'human lock',
  })
  assert.deepEqual(buildChannelModeRequest('room:one', 'digest'), {
    channel_key: 'room:one',
    mode: 'digest',
  })
  assert.deepEqual(buildFocusRequest([' focus ', 'focus', '']), { active_focus: ['focus'] })
})

test('Admin IM client uses only implemented operations endpoints', async () => {
  const api = await read('../src/admin/attention/api.ts')
  const model = await read('../src/admin/attention/model.ts')
  for (const route of [
    '/api/admin/im/node',
    '/api/admin/im/network',
    '/api/admin/im/pairing',
    '/api/admin/im/settings',
    '/api/admin/im/peers',
    '/api/admin/im/rooms',
    '/api/admin/im/relay',
    '/api/admin/im/attention/',
  ])
    assert.ok(api.includes(route), `missing ${route}`)
  assert.ok(model.includes('/api/admin/attention/${encodeURIComponent(owner)}/${action}'))
  assert.match(
    api,
    /\/api\/admin\/im\/rooms\/\$\{encodeURIComponent\(roomId\)\}\/audit\?\$\{query\.toString\(\)\}/,
  )
  assert.match(api, /method: 'PATCH',\s*body: JSON\.stringify\(\{ quota_bytes \}\)/)
  assert.doesNotMatch(api, /\/api\/rooms(?:\/|['"`])/)
})

test('Admin IM console stays operational and transcript audit stays read only', async () => {
  const page = await read('../src/admin/attention/AttentionRoomsPage.tsx')
  assert.match(page, /IM 网络与好友/)
  assert.match(page, /托管房间与存储/)
  assert.match(page, /中继健康与队列/)
  assert.match(page, /注意力与房间策略/)
  assert.match(page, /room\.is_local_member === true/)
  assert.match(page, /messages\.map/)
  assert.equal([...page.matchAll(/<DataTable\b/g)].length, 4)
  assert.doesNotMatch(page, /<table\b/)
  assert.doesNotMatch(
    page,
    /sendMessage|postMessage|reply|recall|编辑消息|发送消息|createRoom|deleteRoom/,
  )
  assert.doesNotMatch(page, /\/api\/rooms(?:\/|['"`])/)
})

test('Admin IM copy has English catalog coverage', () => {
  for (const phrase of [
    'IM 网络与好友',
    '托管房间与存储',
    '中继健康与队列',
    '注意力与房间策略',
    '0 = 无限制',
    '跨设备可达端点（可选）',
    '仅出站节点（经反向流收信）',
    '反向长连在线',
  ]) {
    assert.ok(Object.hasOwn(ENGLISH_PHRASES, phrase), `missing English catalog entry: ${phrase}`)
  }
})
