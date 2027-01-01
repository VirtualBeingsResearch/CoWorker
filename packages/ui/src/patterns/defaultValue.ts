export interface FormatDefaultValueOptions {
  value: unknown
  choices?: readonly { value: string; label: string }[]
  labels: { enabled: string; disabled: string; empty: string }
}

/**
 * Formats a declared default for a settings caption. Booleans use the
 * enabled/disabled labels, select defaults resolve through localized choices,
 * and empty strings fall back to an explicit empty caption. Empty lists return
 * undefined so no redundant caption is painted.
 */
export function formatDefaultValue(options: FormatDefaultValueOptions): string | undefined {
  const { value, choices, labels } = options
  if (value === undefined || (typeof value === 'object' && !Array.isArray(value))) return undefined
  if (typeof value === 'boolean') return value ? labels.enabled : labels.disabled
  if (Array.isArray(value)) return value.length ? value.map(String).join(', ') : undefined
  if (value === '') return labels.empty
  if (choices) {
    const match = choices.find((choice) => choice.value === String(value))
    if (match) return match.label
  }
  return String(value)
}
