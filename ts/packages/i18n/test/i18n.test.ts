import { describe, expect, it } from 'vitest'
import { catalogKeys, configureLocale, tr, withLocale } from '../src/index.js'

describe('@coworker/i18n (SSOT directly from src/coworker/i18n/catalogs)', () => {
  it('loads zh-CN and en catalogs with identical key sets', () => {
    configureLocale('zh-CN')
    const zhKeys = catalogKeys('zh-CN')
    const enKeys = catalogKeys('en')
    expect(zhKeys.length).toBeGreaterThan(50)
    expect(zhKeys).toEqual(enKeys)
  })

  it('switches locale cleanly via AsyncLocalStorage without leaking', () => {
    configureLocale('zh-CN')
    const zh = tr('api.auth.communication_token_invalid')
    const en = withLocale('en', () => tr('api.auth.communication_token_invalid'))
    expect(zh).not.toBe(en)
    expect(zh).not.toBe('api.auth.communication_token_invalid')
    expect(en).not.toBe('api.auth.communication_token_invalid')
  })
})
