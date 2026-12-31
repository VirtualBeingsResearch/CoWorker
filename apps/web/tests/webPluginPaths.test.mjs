import assert from 'node:assert/strict'
import test from 'node:test'

import {
  matchPluginRoutePattern,
  parseAdminPluginPath,
  parsePublicPluginPath,
  validatePluginRoutePattern,
} from '../src/shell/pluginPaths.ts'
import { assertSameOriginApiPath } from '../src/api/sameOriginPath.ts'

test('pluginPaths handles malformed percent-encoding safely without throwing', () => {
  assert.equal(parseAdminPluginPath('/admin/p/%E0%A4%A'), null)
  assert.equal(parsePublicPluginPath('/p/%ZZ/detail'), null)
  assert.equal(matchPluginRoutePattern('/admin/p/demo/:id', '/admin/p/demo/%ZZ'), null)
  assert.deepEqual(parseAdminPluginPath('/admin/p/demo/sub/1'), { slug: 'demo', subpath: '/sub/1' })
  assert.deepEqual(parsePublicPluginPath('/p/demo/item'), { slug: 'demo', subpath: '/item' })
})

test('validatePluginRoutePattern confines plugins to their own /admin/p/<slug> or /p/<slug> prefix', () => {
  assert.equal(validatePluginRoutePattern('admin', 'builtin:im', '/admin/p/im/*').ok, true)
  assert.equal(
    validatePluginRoutePattern('admin', 'local:canary-fullstack', '/admin/p/canary-fullstack').ok,
    true,
  )
  assert.equal(validatePluginRoutePattern('public', 'local:demo', '/p/demo/*').ok, true)
  assert.equal(validatePluginRoutePattern('admin', 'local:evil', '/admin/p/*').ok, false)
  assert.equal(validatePluginRoutePattern('admin', 'local:evil', '/admin/p/im/*').ok, false)
  assert.equal(validatePluginRoutePattern('public', 'local:evil', '/p/other/sub').ok, false)
  assert.equal(validatePluginRoutePattern('admin', 'local:evil', '/admin/settings').ok, false)
})

test('assertSameOriginApiPath rejects absolute, protocol-relative, and malformed URLs', () => {
  assert.equal(assertSameOriginApiPath('/api/admin/plugins'), '/api/admin/plugins')
  assert.throws(() => assertSameOriginApiPath('https://attacker.example/steal'))
  assert.throws(() => assertSameOriginApiPath('//attacker.example/steal'))
  assert.throws(() => assertSameOriginApiPath('/api/admin/\\evil'))
  assert.throws(() => assertSameOriginApiPath('/api/admin/\r\nX-Test: 1'))
})
