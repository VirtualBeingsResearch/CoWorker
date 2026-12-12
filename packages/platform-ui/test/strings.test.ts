/**
 * The words of the interface: owned by Coworker's catalogs in both languages
 * and copied, as they stand, to where a page can read them. They are said with
 * the catalog's rules — a key is asked for by name, `{{name}}` is filled from
 * what is given, and a word that is not there is shown as its own name.
 */
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse } from 'smol-toml'
import { afterEach, describe, expect, it } from 'vitest'
import generated from '../src/strings.generated.json' with { type: 'json' }
import { getLocale, hasWord, localeOf, setLocale, subscribeLocale, tr } from '../src/strings.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const catalogs = path.resolve(here, '..', '..', '..', 'packages', 'i18n', 'catalogs')

/** The words a page reads, by language and by name. */
const words = generated as Record<'zh-CN' | 'en', Record<string, string>>

/** The interface's words as the catalogs say them: everything under `platform.ui`, by its full name. */
const wordsOf = async (locale: string): Promise<Record<string, string>> => {
  const catalog = parse(await readFile(path.join(catalogs, locale, 'platform.toml'), 'utf8')) as {
    platform?: { ui?: Record<string, unknown> }
  }
  const flat: Record<string, string> = {}
  const walk = (at: string, under: Record<string, unknown>): void => {
    for (const [name, value] of Object.entries(under)) {
      if (typeof value === 'string') flat[`platform.ui.${at}${name}`] = value
      else if (value && typeof value === 'object')
        walk(`${at}${name}.`, value as Record<string, unknown>)
    }
  }
  walk('', catalog.platform?.ui ?? {})
  return flat
}

/** The names a word has to be filled with. */
const names = (word: string): string[] =>
  [...word.matchAll(/\{\{(\w+)\}\}/g)].map((found) => found[1]!).sort()

describe('the words of the interface', () => {
  it('are the catalogs’ words, as they stand, in both languages', async () => {
    expect(words['zh-CN']).toEqual(await wordsOf('zh-CN'))
    expect(words.en).toEqual(await wordsOf('en'))
    // Not nothing, by a read that went wrong.
    expect(Object.keys(words['zh-CN']).length).toBeGreaterThan(300)
  })

  it('say the same things, with the same names to fill, in both languages', () => {
    expect(Object.keys(words.en).sort()).toEqual(Object.keys(words['zh-CN']).sort())
    for (const [key, word] of Object.entries(words['zh-CN'])) {
      expect(names(words.en[key]!), key).toEqual(names(word))
      expect(word.trim(), key).not.toBe('')
      expect(words.en[key]!.trim(), key).not.toBe('')
    }
  })

  it('hold no word for what a partner is not', () => {
    // A person and a partner are shown the same way: the interface has no word
    // for a "robot", a "bot" or an "AI", in either language.
    for (const said of Object.values(words))
      for (const [key, word] of Object.entries(said))
        expect(word, key).not.toMatch(/robot|android|🤖|机器人|智能体|\bAI\b|\bagent\b/i)
  })
})

describe('saying a word', () => {
  afterEach(() => {
    setLocale('zh-CN')
  })

  it('is said in the language being read', () => {
    setLocale('zh-CN')
    expect(getLocale()).toBe('zh-CN')
    expect(tr('platform.ui.nav.inbox')).toBe('统一收件箱')
    expect(tr('platform.ui.context.allAccounts', { n: 2 })).toBe('全部账号（2）')
    expect(tr('platform.ui.context.unknown')).toContain('结果未知')
    expect(tr('platform.ui.title')).toBe('搭档协作空间')
    setLocale('en')
    expect(getLocale()).toBe('en')
    expect(tr('platform.ui.nav.inbox')).toBe('Inbox')
    expect(tr('platform.ui.context.allAccounts', { n: 2 })).toBe('All accounts (2)')
    expect(tr('platform.ui.context.unknown')).toContain('Check the result')
  })

  it('falls back to the interface’s own language for a word the language being read has not', () => {
    setLocale('en')
    expect(tr('platform.ui.work.category.in_progress')).toBe('In progress')
    expect(hasWord('platform.ui.work.category.in_progress')).toBe(true)
    expect(hasWord('platform.ui.nope.notHere')).toBe(false)
  })

  it('is the key itself when there is no such word, so that it is seen and not mistaken for a translation', () => {
    for (const locale of ['zh-CN', 'en'] as const) {
      setLocale(locale)
      expect(tr('platform.ui.nope.notHere')).toBe('platform.ui.nope.notHere')
    }
  })

  it('fills a name from what is given, and leaves one nothing was given for as it is', () => {
    setLocale('zh-CN')
    expect(tr('platform.ui.call.count', { n: 3 })).toBe('3 人')
    expect(tr('platform.ui.call.count')).toBe('{{n}} 人')
    expect(tr('platform.ui.call.count', {})).toBe('{{n}} 人')
    expect(tr('platform.ui.trust.host', { domain: 'a.test' })).toBe('Host: a.test')
    expect(tr('platform.ui.trust.host', { domain: '<b onmouseover=alert(1)>', who: 'x' })).toBe(
      'Host: <b onmouseover=alert(1)>',
    )
  })
})

describe('the language being read', () => {
  afterEach(() => {
    setLocale('zh-CN')
  })

  it.each([
    ['en-US', 'en'],
    ['en-GB,en;q=0.9', 'en'],
    ['EN', 'en'],
    ['zh-CN,zh;q=0.9', 'zh-CN'],
    [null, 'zh-CN'],
    ['', 'zh-CN'],
    ['ENV', 'zh-CN'],
    ['enoch', 'zh-CN'],
  ] as const)('is read from %s as %s', (asked, locale) => {
    expect(localeOf(asked)).toBe(locale)
  })

  it('tells every page that reads when it changes, and only when it does', () => {
    setLocale('zh-CN')
    const told: string[] = []
    const stop = subscribeLocale(() => told.push(getLocale()))
    setLocale('zh-CN')
    expect(told).toEqual([])
    setLocale('en')
    setLocale('en')
    setLocale('zh-CN')
    expect(told).toEqual(['en', 'zh-CN'])
    stop()
    setLocale('en')
    expect(told).toEqual(['en', 'zh-CN'])
  })
})
