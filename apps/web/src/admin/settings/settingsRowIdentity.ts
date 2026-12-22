import type { Json } from './types'

// Enumerable symbol metadata follows immutable row spreads and is omitted by JSON serialization.
const settingsRowId = Symbol('settingsRowId')
let nextRowId = 0

type SettingsRowMetadata = { [settingsRowId]?: number }

export function settingsRowKey(row: SettingsRowMetadata & Json) {
  return row[settingsRowId]
}

export function createSettingsRow<T extends Json>(row: T, prior?: Json): T {
  return { ...row, [settingsRowId]: (prior && settingsRowKey(prior)) ?? ++nextRowId }
}

function loadRows(
  rows: Json[],
  prior: Json[] | undefined,
  identity: (row: Json) => string,
  load: (row: Json, prior?: Json) => Json = createSettingsRow,
) {
  const priorByIdentity = new Map<string, Json[]>()
  for (const row of prior ?? []) {
    const key = identity(row)
    const matches = priorByIdentity.get(key)
    if (matches) matches.push(row)
    else priorByIdentity.set(key, [row])
  }
  return rows.map((row) => load(row, priorByIdentity.get(identity(row))?.shift()))
}

export function loadSettingsGroup(group: string, source: Json, prior?: Json): Json {
  const fields = structuredClone(source)
  if (group !== 'llm') return fields
  if (Array.isArray(fields.managed_providers)) {
    fields.managed_providers = loadRows(
      fields.managed_providers,
      prior?.managed_providers,
      (row) => String(row.name || row.type || '').trim(),
      (row, previous) =>
        createSettingsRow(
          {
            ...row,
            ...(Array.isArray(row.model_capabilities) && {
              model_capabilities: loadRows(
                row.model_capabilities,
                previous?.model_capabilities,
                (capability) => String(capability.model || '').trim(),
              ),
            }),
          },
          previous,
        ),
    )
  }
  if (Array.isArray(fields.model_prices)) {
    fields.model_prices = loadRows(fields.model_prices, prior?.model_prices, (row) =>
      JSON.stringify([String(row.provider || '').trim(), String(row.model || '').trim()]),
    )
  }
  return fields
}

export function loadSettingsDraft(source: Json): Json {
  return Object.fromEntries(
    Object.entries(source).map(([group, fields]) => [group, loadSettingsGroup(group, fields)]),
  )
}
