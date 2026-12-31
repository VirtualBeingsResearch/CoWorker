import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

const read = (name) => readFile(new URL(`../src/admin/${name}.tsx`, import.meta.url), 'utf8')

// JSX opening tags span lines and may contain `>` inside attribute expressions,
// so scan balanced braces instead of relying on the old single-line formatting.
function openingTags(source, tagName) {
  const tags = []
  for (const match of source.matchAll(new RegExp(`<${tagName}\\b`, 'g'))) {
    let depth = 0
    for (let index = match.index; index < source.length; index += 1) {
      const char = source[index]
      if (char === '{') depth += 1
      else if (char === '}') depth -= 1
      else if (char === '>' && depth === 0) {
        tags.push(source.slice(match.index, index + 1))
        break
      }
    }
  }
  return tags
}

test('first-run form retains a submit button and non-submitting catalog discovery', async () => {
  const bootstrap = await read('AdminBootstrap')
  const bootstrapForm = openingTags(bootstrap, 'form').find((tag) =>
    /\bclassName=\{ac\('bootstrap-form'\)\}/.test(tag),
  )
  assert.ok(bootstrapForm, 'bootstrap form must exist')
  assert.match(
    bootstrapForm,
    /\bonKeyDown=\{[\s\S]*?guardComposition\(event\.nativeEvent\)/,
    'bootstrap form must keep its composition guard before submitting',
  )
  assert.match(bootstrapForm, /\bonSubmit=\{submit\}/)
  const buttons = openingTags(bootstrap, 'Button')
  assert.ok(
    buttons.some((tag) => /\btype="submit"/.test(tag) && /\bdisabled=\{\s*submitting\b/.test(tag)),
    'bootstrap form must keep a submit button disabled while submitting',
  )
  assert.ok(
    buttons.some(
      (tag) =>
        /\btype="button"/.test(tag) && /\bonClick=\{\(\) => void discoverModels\(\)\}/.test(tag),
    ),
    'catalog discovery must stay a non-submitting button',
  )
})

test('pinned memory creation retains required fields and native form submission', async () => {
  const memory = await read('AdminMemoryPage')
  const pinForm = memory.match(
    /<form className=\{ac\('hub-pin-form'\)\} onSubmit=\{addPin\}>([\s\S]*?)<\/form>/,
  )?.[1]
  assert.ok(pinForm)
  assert.match(pinForm, /<Input\s+required\b/)
  assert.match(pinForm, /<Textarea\s+required\b/)
  assert.match(pinForm, /<Button\b[^>]*\btype="submit"[^>]*disabled=\{pinSaving\}/)
})
