import { expect, it } from 'vitest'
import en from '../locale/en.json' with { type: 'json' }
import zh from '../locale/zh.json' with { type: 'json' }
import { conversationLocale } from '../src/client/conversationLocale.js'
import { pairingInput } from '../src/client/pairingInput.js'
import { peersLocale } from '../src/client/peersLocale.js'

const placeholders = (text: string) =>
  [...text.matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map((m) => m[1]).sort()

it('checks the UTF-8 limit on the code actually sent, ignoring surrounding whitespace', () => {
  const code = 'a'.repeat(16 * 1024)
  expect(pairingInput(` \n${code}\r\n`)).toEqual({ code, tooLong: false })
  expect(pairingInput(`${code}a`).tooLong).toBe(true)
  expect(pairingInput('你'.repeat(5462)).tooLong).toBe(true)
  expect(pairingInput(' \n').code).toBe('')
})

it('ships both languages for the plugin settings shortcuts', () => {
  expect(Object.keys(en.ui).sort()).toEqual(Object.keys(zh.ui).sort())
  for (const catalog of [en.ui, zh.ui]) {
    expect(catalog['settings.description']).toBeTruthy()
    expect(catalog['settings.tools']).toBeTruthy()
    expect(catalog['settings.navigationFailed']).toBeTruthy()
  }
})

it('keeps peer probe and delivery-blocked copy synchronized across English and Chinese', () => {
  for (const [enCatalog, zhCatalog] of [
    [peersLocale(0), peersLocale(1)],
    [conversationLocale(0), conversationLocale(1)],
  ] as const) {
    expect(Object.keys(enCatalog).sort()).toEqual(Object.keys(zhCatalog).sort())
    for (const key of Object.keys(enCatalog)) {
      expect(enCatalog[key], `missing en key ${key}`).toBeTruthy()
      expect(zhCatalog[key], `missing zh key ${key}`).toBeTruthy()
      expect(placeholders(enCatalog[key]!), `placeholder mismatch for ${key}`).toEqual(
        placeholders(zhCatalog[key]!),
      )
    }
  }
  expect(peersLocale(0)['peers.pairing.importHelp']).toContain('im-id:v1:')
  expect(peersLocale(1)['peers.pairing.importHelp']).toContain('im-id:v1:')
})
