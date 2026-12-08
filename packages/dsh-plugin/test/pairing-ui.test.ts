import { expect, it } from 'vitest'
import en from '../locale/en.json' with { type: 'json' }
import zh from '../locale/zh.json' with { type: 'json' }
import { pairingInput } from '../src/client/pairingInput.js'

it('checks the UTF-8 limit on the code actually sent, ignoring surrounding whitespace', () => {
  const code = 'a'.repeat(16 * 1024)
  expect(pairingInput(` \n${code}\r\n`)).toEqual({ code, tooLong: false })
  expect(pairingInput(`${code}a`).tooLong).toBe(true)
  expect(pairingInput('你'.repeat(5462)).tooLong).toBe(true)
  expect(pairingInput(' \n').code).toBe('')
})

it('ships both languages for the plugin settings shortcuts and Workbench introduction', () => {
  expect(Object.keys(en.ui).sort()).toEqual(Object.keys(zh.ui).sort())
  for (const catalog of [en.ui, zh.ui]) {
    expect(catalog['settings.description']).toBeTruthy()
    expect(catalog['settings.tools']).toBeTruthy()
    expect(catalog['settings.navigationFailed']).toBeTruthy()
    expect(catalog['workbench.description']).toBeTruthy()
  }
})
