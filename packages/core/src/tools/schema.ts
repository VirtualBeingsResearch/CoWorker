import { tr } from '@coworker/i18n'
import type { ToolDefinition } from './registry.js'

type SchemaObject = Record<string, unknown>

function isSchemaObject(value: unknown): value is SchemaObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** `tr()` returns the key itself when the current catalog has no entry for it. */
function hasCatalogEntry(key: string): boolean {
  return tr(key) !== key
}

/** `tool_schema.description.<tool>` when the catalog defines it, else the fallback. */
export function localizedToolDescription(toolName: string, fallback: string): string {
  const key = `tool_schema.description.${toolName}`
  return hasCatalogEntry(key) ? tr(key) : fallback
}

/**
 * `tool_schema.parameter.<tool>.<a>.<b>` (nested array items use an `item`
 * segment) when the catalog defines it, else the fallback.
 */
export function localizedParameterDescription(
  toolName: string,
  parameterPath: string[],
  fallback: string | undefined,
): string | undefined {
  if (parameterPath.length === 0) return fallback
  const key = `tool_schema.parameter.${toolName}.${parameterPath.join('.')}`
  if (hasCatalogEntry(key)) return tr(key)
  return fallback
}

function localizeSchemaNode(
  node: SchemaObject,
  toolName: string,
  parameterPath: string[],
): SchemaObject {
  const out: SchemaObject = { ...node }
  if (parameterPath.length > 0) {
    const localized = localizedParameterDescription(
      toolName,
      parameterPath,
      typeof node['description'] === 'string' ? node['description'] : undefined,
    )
    if (localized !== undefined) out['description'] = localized
  }
  const properties = node['properties']
  if (isSchemaObject(properties)) {
    const localizedProperties: SchemaObject = {}
    for (const [name, child] of Object.entries(properties)) {
      localizedProperties[name] = isSchemaObject(child)
        ? localizeSchemaNode(child, toolName, [...parameterPath, name])
        : child
    }
    out['properties'] = localizedProperties
  }
  const items = node['items']
  if (isSchemaObject(items)) {
    out['items'] = localizeSchemaNode(items, toolName, [...parameterPath, 'item'])
  }
  return out
}

/**
 * Returns a copy of `definition` whose tool and parameter descriptions are taken
 * from the `tool_schema` catalog of the active locale, mirroring Python's
 * `ToolDefinition.to_schema`. Descriptions the catalog does not define (for
 * example parameters that only exist in the TypeScript runtime) keep the
 * definition's own text. The original object is never mutated.
 */
export function localizeToolDefinition(definition: ToolDefinition): ToolDefinition {
  return {
    name: definition.name,
    description: localizedToolDescription(definition.name, definition.description),
    parameters: localizeSchemaNode(definition.parameters, definition.name, []),
    ...(definition.activityKind ? { activityKind: definition.activityKind } : {}),
  }
}
