import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { readAdminStyles } from './helpers/readAdminStyles.mjs'

import { bootstrapTimezoneAdvice } from '../src/admin/bootstrapTimezone.ts'
import { lookupEnglishByChinese } from './helpers/i18nTestCatalog.mjs'

const adminApp = await readFile(new URL('../src/admin/AdminApp.tsx', import.meta.url), 'utf8')
const bootstrap = await readFile(
  new URL('../src/admin/AdminBootstrap.tsx', import.meta.url),
  'utf8',
)
const adminCss = await readAdminStyles()

test('recommends TZ without creating a runtime timezone setting', () => {
  assert.deepEqual(bootstrapTimezoneAdvice('Asia/Shanghai'), {
    available: true,
    detectedTimezone: 'Asia/Shanghai',
    recommendation: 'TZ=Asia/Shanghai',
  })
})

test('does not recommend an environment override when detection is unavailable', () => {
  assert.deepEqual(bootstrapTimezoneAdvice(''), {
    available: false,
    detectedTimezone: '',
    recommendation: '',
  })
})

test('keeps browser timezone detection outside bootstrap configuration', () => {
  assert.match(
    bootstrap,
    /configurationBaseline\] = useState<Json>\(\(\) => structuredClone\(configurationDefaults\)\)/,
  )
  assert.match(bootstrap, /data\.server_timezone/)
  assert.match(adminApp, /setServerTimezone\(normalizeServerTimezone\(result\.server_timezone\)\)/)
  assert.doesNotMatch(bootstrap, /changeConfiguration\(\s*'i18n'\s*,\s*'timezone'/)
  assert.doesNotMatch(bootstrap, /configuration\s*\.\s*i18n\s*\?\.\s*timezone/)
})

test('labels the API dialect selector as provider type', () => {
  assert.match(bootstrap, /\{t\(['"]bootstrap\.provider_type['"]\)\}/)
  assert.doesNotMatch(bootstrap, /\{\s*t\(\s*['"]服务类型['"]\s*\)\s*\}/)
  assert.equal(lookupEnglishByChinese('供应商类型'), 'Provider type')
})

test('renders name examples as non-interactive illustrations', () => {
  assert.match(bootstrap, /nameExamples\.map\((?:\(example\)|example) =>\s*\(?\s*<span/)
  assert.doesNotMatch(bootstrap, /nameExamples\.map\((?:\(example\)|example) =>\s*\(?\s*<button/)
})

test('keeps the timezone recommendation visible when translated text wraps', () => {
  assert.match(
    bootstrap,
    /<span>\s*<span>\{t\(['"]bootstrap\.browser_suggestion['"]\)\}<\/span>\s*<code>\{timezoneAdvice\.recommendation\}<\/code>\s*<\/span>/,
  )
  assert.match(adminCss, /\.bootstrap-timezone-guidance > span \{[^}]*flex-wrap: wrap;/)
  assert.match(adminCss, /\.bootstrap-timezone-guidance code \{[^}]*white-space: nowrap;/)
  assert.doesNotMatch(
    adminCss,
    /\.bootstrap-timezone-guidance > span \{[^}]*text-overflow: ellipsis;/,
  )
})

test('keeps the translated active-mode recommendation readable', () => {
  assert.match(
    adminCss,
    /\.bootstrap-mode-inline > span b \{[^}]*text-wrap: balance;[^}]*white-space: normal;/,
  )
  assert.doesNotMatch(adminCss, /\.bootstrap-mode-inline > span b \{[^}]*text-overflow: ellipsis;/)
})

test('keeps the translated runtime-timezone heading on one compact line', () => {
  assert.match(bootstrap, /className=\{ac\(['"]bootstrap-runtime-label['"]\)\}/)
  assert.match(
    adminCss,
    /\.bootstrap-runtime-default \.bootstrap-runtime-label \{ white-space: nowrap; \}/,
  )
  assert.equal(lookupEnglishByChinese('由系统环境决定'), 'System-managed')
})
