import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { readAdminStyles } from './helpers/readAdminStyles.mjs'

import {
  costEntries,
  formatCostSummary,
  formatCurrencyAmount,
  usageCost,
} from '../src/lib/usageStats.ts'
import {
  COMMON_MODEL_PRICE_CURRENCIES,
  modelPriceCurrencyLabel,
  validateModelPrices,
} from '../src/admin/settings/modelPricing.ts'
import { filterEditableComboboxOptions } from '../../../packages/ui/src/primitives/comboboxOptions.ts'

const analytics = await readFile(
  new URL('../src/admin/UsageAnalytics.tsx', import.meta.url),
  'utf8',
)
const adminApp = await readFile(new URL('../src/admin/AdminApp.tsx', import.meta.url), 'utf8')
const bootstrap = await readFile(
  new URL('../src/admin/AdminBootstrap.tsx', import.meta.url),
  'utf8',
)
const forms = await readFile(
  new URL('../src/admin/ConfigurationFields.tsx', import.meta.url),
  'utf8',
)
const settings = await readFile(
  new URL('../src/admin/AdminSettingsPage.tsx', import.meta.url),
  'utf8',
)
const editableCombobox = await readFile(
  new URL('../../../packages/ui/src/primitives/EditableCombobox.tsx', import.meta.url),
  'utf8',
)
const editableComboboxCss = await readFile(
  new URL('../../../packages/ui/src/primitives/EditableCombobox.module.css', import.meta.url),
  'utf8',
)
const overview = await readFile(new URL('../src/admin/UsageOverview.tsx', import.meta.url), 'utf8')
const costSummary = await readFile(
  new URL('../src/admin/CurrencyCostSummary.tsx', import.meta.url),
  'utf8',
)
const adminCss = await readAdminStyles()

test('formats and orders independent currency estimates', () => {
  assert.deepEqual(costEntries({ USD: 1.25, CNY: 8.5, invalid: Number.NaN }), [
    ['CNY', 8.5],
    ['USD', 1.25],
  ])
  assert.match(formatCurrencyAmount('USD', 1.25, 'en'), /\$1\.25/)
  assert.match(formatCostSummary({ USD: 1.25, CNY: 8.5 }, 'en'), /CN¥8\.50.*\$1\.25/)
  assert.equal(usageCost({ estimated_costs: { USD: 0.375 } }, 'USD'), 0.375)
  assert.equal(usageCost({ estimated_costs: { USD: 0.375 } }, 'CNY'), 0)
})

test('offers token and currency trends with matching period comparisons', () => {
  assert.match(analytics, /type UsageTrendMetric = 'tokens' \| `currency:\$\{string\}`/)
  assert.match(
    analytics,
    /<TrendMetricToggle\s+currencies=\{currencies\}[^>]*metric=\{activeTrendMetric\}/,
  )
  assert.match(analytics, /const currentTrendValue = trendValue\(windowStats, activeTrendMetric\)/)
  assert.match(
    analytics,
    /const previousTrendValue = previousStats\s*\?\s*trendValue\(previousStats, activeTrendMetric\)/,
  )
})

test('exports dynamic currency columns and explicit pricing coverage', () => {
  assert.match(analytics, /'priced_tokens',[\s\S]*'unpriced_tokens',[\s\S]*'pricing_coverage'/)
  assert.match(analytics, /costEntries\(windowStats\?\.estimated_costs\)/)
  assert.match(analytics, /estimated_cost_\$\{currency\.toLowerCase\(\)\}/)
  assert.match(analytics, /item\.estimated_costs\?\.\[currency\] \?\? ''/)
})

test('validates price identity, currency, rates, and duplicate pairs before saving', () => {
  const price = {
    provider: 'openai',
    model: 'gpt-5.2',
    currency: 'usd',
    input_per_million: 1.75,
    output_per_million: 14,
    cached_input_per_million: null,
  }
  assert.equal(validateModelPrices([price]), null)
  assert.equal(validateModelPrices([{ ...price, provider: ' ' }]), 'identity')
  assert.equal(validateModelPrices([{ ...price, currency: 'US' }]), 'currency')
  assert.equal(validateModelPrices([{ ...price, input_per_million: -1 }]), 'rates')
  assert.equal(
    validateModelPrices([{ ...price, output_per_million: Number.POSITIVE_INFINITY }]),
    'rates',
  )
  assert.equal(validateModelPrices([{ ...price, cached_input_per_million: -0.1 }]), 'cached_rate')
  assert.equal(validateModelPrices([price, { ...price }]), 'duplicate')
  assert.match(forms, /const validationError = validateModelPrices\(value\)/)
  assert.match(
    forms,
    /validationMessage && \(\s*<p className=\{ac\(['"]field-error['"]\)\} role="alert">/,
  )
})

test('suggests common localized currencies while retaining custom codes', () => {
  assert.deepEqual(COMMON_MODEL_PRICE_CURRENCIES.slice(0, 6), [
    'CNY',
    'USD',
    'EUR',
    'JPY',
    'HKD',
    'GBP',
  ])
  assert.ok(COMMON_MODEL_PRICE_CURRENCIES.every((currency) => /^[A-Z]{3}$/.test(currency)))
  assert.match(modelPriceCurrencyLabel('USD', 'en'), /^USD · /)
  const options = COMMON_MODEL_PRICE_CURRENCIES.map((value) => ({ value }))
  assert.equal(
    filterEditableComboboxOptions(options, null).length,
    COMMON_MODEL_PRICE_CURRENCIES.length,
  )
  assert.deepEqual(
    filterEditableComboboxOptions(options, 'usd').map((option) => option.value),
    ['USD'],
  )
  assert.match(forms, /<EditableCombobox[\s\S]*model-price-currency-/)
  assert.match(forms, /<EditableCombobox[\s\S]*model-price-provider-/)
  assert.match(bootstrap, /<EditableCombobox\s+id="bootstrap-model-input"/)
  assert.match(editableCombobox, /function openAll\(\)/)
  assert.match(editableCombobox, /setQuery\(null\)/)
  assert.match(editableCombobox, /setHighlightedIndex\(selectedIndex\)/)
  assert.match(editableCombobox, /setHighlightedIndex\(-1\)/)
  assert.match(editableCombobox, /role="combobox"/)
  assert.match(editableCombobox, /role="listbox"/)
  assert.match(editableComboboxCss, /\.root > \.input\s*\{[^}]*inline-size: 100%/)
  assert.doesNotMatch(forms, /provider-price-card-heading/)
  assert.match(forms, /provider-price-remove/)
  assert.match(forms, /settings\.choose_a_common_currency_or_enter_another_three/)
})

test('keeps multi-currency spend compact and links summaries to pricing', () => {
  assert.match(costSummary, /entries\.slice\(0, collapsedLimit\)/)
  assert.match(costSummary, /aria-expanded=\{expanded\}/)
  assert.match(overview, /<CurrencyCostSummary\s+costs=\{windowStats\.estimated_costs\}/)
  assert.match(overview, /className=\{ac\(['"]usage-pricing-shortcut['"]\)\} href=\{pricingHref\}/)
  assert.match(analytics, /className=\{ac\(['"]usage-metric-link['"]\)\} href=\{pricingHref\}/)
  assert.match(adminApp, /pricingHref=\{modelPricingHref\(\)\}/)
  assert.match(settings, /scrollIntoView\(\{ behavior: 'smooth', block: 'start' \}\)/)
  // Eight analytics cards form two balanced rows; the five-card overview stays
  // on one row at desktop widths.
  assert.match(adminCss, /usage-analytics-metrics \{[^}]*repeat\(4/)
  assert.match(adminCss, /\.hub-usage-metrics \{[^}]*repeat\(5/)
})
