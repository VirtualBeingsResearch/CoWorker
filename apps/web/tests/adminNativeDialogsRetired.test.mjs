import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'
import test from 'node:test'

const root = fileURLToPath(new URL('../src/', import.meta.url))
const adminRoot = fileURLToPath(new URL('../src/admin/', import.meta.url))

function sources(directory) {
  return readdirSync(directory, { recursive: true, encoding: 'utf8' })
    .filter((name) => /\.(?:[cm]?[jt]sx?)$/.test(name))
    .map((name) => directory + name.replaceAll('\\', '/'))
}

test('native confirm dialogs and hand-rolled modal layers stay retired', () => {
  const offenders = []
  for (const file of sources(root)) {
    const source = readFileSync(file, 'utf8')
    if (/\b(?:window\.)?confirm\(/.test(source)) offenders.push(`${file}: native confirm() call`)
    if (/className=(?:"[^"]*\bmodal-layer\b|{[^}]*\bmodal-layer\b)/.test(source))
      offenders.push(`${file}: modal-layer markup`)
  }
  assert.deepEqual(offenders, [])
})

test('admin history writes keep the navigation index intact', () => {
  for (const file of sources(adminRoot)) {
    const source = readFileSync(file, 'utf8')
    if (file.replaceAll('\\', '/').endsWith('/adminHistory.ts')) continue
    assert.equal(
      /history\.(?:pushState|replaceState)\(\s*null/.test(source),
      false,
      `${file} must write history through adminHistory helpers`,
    )
  }
})
