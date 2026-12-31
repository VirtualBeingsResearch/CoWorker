import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

const adminApp = await readFile(
  new URL('../src/admin/AdminModelsPage.tsx', import.meta.url),
  'utf8',
)

test('model orchestration reports switch, save, and catalog refresh outcomes', () => {
  assert.match(adminApp, /next\.active_changed/)
  assert.match(adminApp, /models\.main_model_switched_to_provider_model/)
  assert.match(adminApp, /models\.main_model_unchanged_it_is_still_provider_model/)
  assert.match(adminApp, /models\.model_orchestration_saved_and_hot_updated/)
  assert.match(adminApp, /failedProviders\.length/)
  assert.match(adminApp, /<NoticeBanner tone="success" role="status">/)
})

test('all model orchestration model fields use provider catalog comboboxes', () => {
  assert.match(
    adminApp,
    /const summaryModelOptions = modelOptionsFor\(draft\.summary\.provider \|\| draft\.active\.provider\)/,
  )
  assert.match(adminApp, /const visionModelOptions = modelOptionsFor\(draft\.vision\.provider\)/)
  assert.match(
    adminApp,
    /<EditableCombobox\s+id="summary-model-input"[^>]*options=\{summaryModelOptions\}/,
  )
  assert.match(
    adminApp,
    /<EditableCombobox\s+id="vision-model-input"[^>]*options=\{visionModelOptions\}/,
  )
})

test('memory extraction chooses one provider/model pair and keeps the thinking switch', () => {
  assert.match(adminApp, /const MEMORY_MODEL_SEPARATOR = '\\u0000'/)
  assert.match(
    adminApp,
    /const memoryModelOptions: Array<\{ value: string; label: string \}> = \[\s*\{/,
  )
  assert.match(
    adminApp,
    /<Select\b[^>]*aria-labelledby="memory-model-label"[^>]*value=\{memoryModelValue\}[^>]*onChange=\{chooseMemoryModel\}[^>]*options=\{memoryModelOptions\}/,
  )
  assert.match(adminApp, /<Switch\s+checked=\{draft\.mem0\.thinking\}/)
})
