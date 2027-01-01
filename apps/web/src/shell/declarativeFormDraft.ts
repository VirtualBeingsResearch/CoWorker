import type { DeclarativeConfigUi, DeclarativeFieldSchema } from '@coworker/web-contracts'

export function bindingSection(
  config: Readonly<Record<string, unknown>>,
  binding: DeclarativeConfigUi['binding'],
): Record<string, unknown> {
  if (binding.mode === 'legacy_group') {
    const section = config[binding.group]
    return isRecord(section) ? section : {}
  }
  const plugins = isRecord(config.plugins) ? config.plugins : {}
  const pluginConfigs = isRecord(plugins.config) ? plugins.config : {}
  const section = pluginConfigs[binding.pluginId]
  return isRecord(section) ? section : {}
}

export function defaultValueForField(field: DeclarativeFieldSchema): unknown {
  if (field.defaultValue !== undefined) {
    return Array.isArray(field.defaultValue) ? [...field.defaultValue] : field.defaultValue
  }
  switch (field.type) {
    case 'boolean':
      return false
    case 'string_list':
      return []
    case 'json':
      return {}
    default:
      return ''
  }
}

export function pickInitialDraft(
  section: Record<string, unknown>,
  fields: readonly DeclarativeFieldSchema[],
): Record<string, unknown> {
  const draft: Record<string, unknown> = {}
  for (const field of fields) {
    if (field.type === 'secret') continue
    draft[field.key] = Object.prototype.hasOwnProperty.call(section, field.key)
      ? structuredClone(section[field.key])
      : defaultValueForField(field)
  }
  return draft
}

export function changedDraftFields(
  serverSection: Record<string, unknown>,
  draft: Record<string, unknown>,
  fields: readonly DeclarativeFieldSchema[],
): Record<string, unknown> {
  const diff: Record<string, unknown> = {}
  for (const field of fields) {
    if (field.type === 'secret') continue
    const nextVal = draft[field.key]
    const prevVal = Object.prototype.hasOwnProperty.call(serverSection, field.key)
      ? serverSection[field.key]
      : defaultValueForField(field)
    if (JSON.stringify(nextVal) !== JSON.stringify(prevVal)) {
      diff[field.key] = nextVal
    }
  }
  return diff
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}
