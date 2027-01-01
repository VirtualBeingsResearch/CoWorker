import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import {
  formatSafePathForDisplay,
  isAdminPathname,
  isChunkLoadError,
  isKnownPublicPathname,
} from '../src/shell/routeMatch.ts'
import { isUnknownAdminLocation } from '../src/admin/adminNavigation.ts'

test('isAdminPathname matches only the /admin segment', () => {
  assert.equal(isAdminPathname('/admin'), true)
  assert.equal(isAdminPathname('/admin/'), true)
  assert.equal(isAdminPathname('/admin/models'), true)
  assert.equal(isAdminPathname('/adminfoo'), false)
  assert.equal(isAdminPathname('/'), false)
  assert.equal(isAdminPathname('/foo'), false)
})

test('isKnownPublicPathname recognizes only the status home and public plugin routes', () => {
  assert.equal(isKnownPublicPathname('/'), true)
  assert.equal(isKnownPublicPathname('/index.html'), true)
  assert.equal(isKnownPublicPathname('/p/im'), true)
  assert.equal(isKnownPublicPathname('/p/im/room'), true)
  assert.equal(isKnownPublicPathname('/foo'), false)
  assert.equal(isKnownPublicPathname('/p'), false)
  assert.equal(isKnownPublicPathname('/p/'), false)
  assert.equal(isKnownPublicPathname('/adminfoo'), false)
})

test('isUnknownAdminLocation distinguishes known, legacy, plugin, and unknown Hub paths', () => {
  const admin = 'https://coworker.example.invalid/admin'
  for (const location of [
    admin,
    `${admin}/overview`,
    `${admin}?section=models`,
    `${admin}?section=relay`,
    `${admin}?section=attention`,
    `${admin}/p/im`,
  ]) {
    assert.equal(isUnknownAdminLocation(location), false, location)
  }
  for (const location of [
    `${admin}/unknown`,
    `${admin}/overview/extra`,
    `${admin}?section=unknown`,
    `${admin}/p`,
  ]) {
    assert.equal(isUnknownAdminLocation(location), true, location)
  }
})

test('formatSafePathForDisplay never leaks query strings or fragments', () => {
  assert.equal(formatSafePathForDisplay('/admn/settings?token=secret#frag'), '/admn/settings')
  assert.equal(
    formatSafePathForDisplay('https://hub.local/admn/settings?token=secret#frag'),
    '/admn/settings',
  )
  assert.equal(formatSafePathForDisplay('/foo%20bar?token=secret'), '/foo bar')
  assert.equal(formatSafePathForDisplay('/p/%E0%A4%A?token=secret'), '/p/%E0%A4%A')
  const long = formatSafePathForDisplay(`/${'a'.repeat(200)}?token=secret#frag`)
  assert.ok(long.length <= 64)
  assert.ok(long.includes('…'))
  assert.ok(!long.includes('secret'))
})

test('isChunkLoadError detects dynamic import and chunk failure errors', () => {
  const chunkError = new Error('loading chunk failed')
  chunkError.name = 'ChunkLoadError'
  assert.equal(isChunkLoadError(chunkError), true)
  assert.equal(
    isChunkLoadError(new Error('Failed to fetch dynamically imported module: /assets/Admin.js')),
    true,
  )
  assert.equal(isChunkLoadError(new Error('Importing a module script failed.')), true)
  assert.equal(isChunkLoadError(new Error('error loading dynamically imported module')), true)
  assert.equal(isChunkLoadError('ChunkLoadError: boom'), true)
  assert.equal(isChunkLoadError({ name: 'ChunkLoadError' }), true)
  assert.equal(isChunkLoadError(new Error('ordinary render failure')), false)
  assert.equal(isChunkLoadError(null), false)
})

const adminAppSource = await readFile(new URL('../src/admin/AdminApp.tsx', import.meta.url), 'utf8')
const appErrorBoundarySource = await readFile(
  new URL('../src/shell/AppErrorBoundary.tsx', import.meta.url),
  'utf8',
)

test('admin 404 title waits for an authenticated ready app state', () => {
  assert.ok(
    adminAppSource.includes(
      'const showAdminNotFound = ready && bootstrap !== null && !bootstrap.required && adminNotFound',
    ),
  )
  assert.ok(adminAppSource.includes('document.title = showAdminNotFound'))
})

test('root error boundary refreshes the language when it catches a crash', () => {
  assert.match(
    appErrorBoundarySource,
    /static getDerivedStateFromError[\s\S]*?language: detectInitialLanguage\(\)/,
  )
})
