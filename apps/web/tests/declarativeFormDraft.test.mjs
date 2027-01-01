import assert from 'node:assert/strict'
import test from 'node:test'
import {
  bindingSection,
  changedDraftFields,
  defaultValueForField,
  pickInitialDraft,
} from '../src/shell/declarativeFormDraft.ts'

const fields = [
  { key: 'enabled', type: 'boolean', labelKey: 'enabled', defaultValue: true },
  { key: 'mode', type: 'select', labelKey: 'mode', defaultValue: 'sandbox' },
  { key: 'port', type: 'integer', labelKey: 'port', defaultValue: 19100 },
  { key: 'hosts', type: 'string_list', labelKey: 'hosts', defaultValue: ['127.0.0.1'] },
  { key: 'custom', type: 'boolean', labelKey: 'custom' },
  { key: 'secret', type: 'secret', labelKey: 'secret' },
]

test('declarative draft seeds unconfigured fields from declared defaults, not false/empty', () => {
  const section = {}
  const draft = pickInitialDraft(section, fields)
  assert.deepEqual(draft, {
    enabled: true,
    mode: 'sandbox',
    port: 19100,
    hosts: ['127.0.0.1'],
    custom: false,
  })
  assert.deepEqual(changedDraftFields(section, draft, fields), {})

  draft.hosts.push('example.internal')
  assert.deepEqual(changedDraftFields(section, draft, fields), {
    hosts: ['127.0.0.1', 'example.internal'],
  })
  draft.hosts = ['127.0.0.1']
  assert.deepEqual(defaultValueForField(fields[0]), true)
  assert.notEqual(defaultValueForField(fields[3]), fields[3].defaultValue)
})

test('configured values win over defaults and dot-containing plugin ids resolve cleanly', () => {
  const config = {
    plugins: {
      config: {
        'builtin:demo.with.dots': { mode: 'public', enabled: false },
      },
    },
  }
  const section = bindingSection(config, {
    mode: 'plugin_config',
    pluginId: 'builtin:demo.with.dots',
  })
  const draft = pickInitialDraft(section, fields)
  assert.equal(draft.mode, 'public')
  assert.equal(draft.enabled, false)
  assert.equal(draft.port, 19100)
})
