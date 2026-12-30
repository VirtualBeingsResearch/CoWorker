import { type SelectOption, type SelectEntry } from '@coworker/ui/primitives'
import type { Json } from './settings/types'
import type { TranslateFn } from '../i18n/admin'

const PROVIDER_LABELS: Record<string, string> = {
  anthropic: 'Anthropic',
  openai: 'OpenAI',
  deepseek: 'DeepSeek',
  qwen: "common.qwen",
  zhipu: "common.zhipu_glm",
  minimax: 'MiniMax',
  'opencode-go': "common.opencode_go",
  openai_compatible: "common.generic_openai_compatible",
  anthropic_compatible: "common.generic_anthropic_compatible",
  openai_responses_compatible: "common.generic_openai_responses_compatible",
  google: 'Google Gemini',
  openrouter: 'OpenRouter',
  xai: 'xAI',
  'moonshotai-cn': 'Moonshot CN (Kimi)',
  moonshotai: 'Moonshot (Kimi)',
  groq: 'Groq',
  mistral: 'Mistral',
  opencode: 'OpenCode',
}

const PROVIDER_CATEGORY_LABELS: Record<string, string> = {
  featured: "common.common_providers",
  builtin: "common.more_built_in_providers",
  generic: "common.generic_compatible_protocols",
}

// Older backends do not send provider_types; keep the original flat list for them.
export const FALLBACK_PROVIDER_TYPES: Json[] = [
  'openai',
  'anthropic',
  'deepseek',
  'qwen',
  'zhipu',
  'minimax',
  'opencode-go',
  'openai_compatible',
].map((type) => ({ type }))

const THINKING_EFFORT_OPTIONS = ['', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']

// The API keeps the provider-native enum values; the menu speaks the UI language.
const THINKING_EFFORT_LABELS: Record<string, string> = {
  '': "common.provider_default",
  none: "common.thinking_off",
  minimal: "common.very_low",
  low: "common.low",
  medium: "common.medium",
  high: "common.high",
  xhigh: "common.very_high",
  max: "common.maximum",
}

const PROVIDER_DEFAULT_MODELS: Record<string, string> = {
  anthropic: 'claude-sonnet-5-5',
  openai: 'gpt-6.1-sol',
  deepseek: 'deepseek-flash',
  qwen: 'qwen3.8-max',
  zhipu: 'glm-5.3',
  minimax: 'MiniMax-M3',
  'opencode-go': 'deepseek-v4.1-flash',
}

// Locale names stay in their own language in both UI locales.
export const LOCALE_OPTIONS: SelectOption[] = [
  { value: 'zh-CN', label: '简体中文 (zh-CN)' },
  { value: 'en', label: 'English (en)' },
]

export const thinkingEffortOptions = (t: TranslateFn): SelectOption[] =>
  THINKING_EFFORT_OPTIONS.map((level) => ({
    value: level,
    label: t(THINKING_EFFORT_LABELS[level] || level),
  }))

export const providerOptions = (names: string[]): SelectOption[] =>
  names.map((name) => ({ value: name, label: name }))

function providerTypeLabel(item: Json, t: TranslateFn) {
  const type = String(item.type)
  return t(PROVIDER_LABELS[type] || item.label || type)
}

export function providerTypeSelectEntries(
  descriptors: Json[],
  currentValue: string,
  t: TranslateFn,
): SelectEntry[] {
  const known = new Set(descriptors.map((item: Json) => String(item.type)))
  const option = (item: Json): SelectOption => ({
    value: String(item.type),
    label: providerTypeLabel(item, t),
  })
  const extra: SelectOption[] =
    currentValue && !known.has(currentValue)
      ? [{ value: currentValue, label: t(PROVIDER_LABELS[currentValue] || currentValue) }]
      : []
  const categories = Object.keys(PROVIDER_CATEGORY_LABELS)
  if (!descriptors.some((item: Json) => categories.includes(item.category)))
    return [...descriptors.map(option), ...extra]
  const grouped = categories.flatMap((category) => {
    const items = descriptors.filter((item: Json) => item.category === category)
    return items.length
      ? [{ label: t(PROVIDER_CATEGORY_LABELS[category]), options: items.map(option) }]
      : []
  })
  return [
    ...grouped,
    ...descriptors.filter((item: Json) => !categories.includes(item.category)).map(option),
    ...extra,
  ]
}

export function preferredModelFor(providerType: string, models: string[], explicitDefault = '') {
  if (explicitDefault && (models.length === 0 || models.includes(explicitDefault)))
    return explicitDefault
  const preferred = PROVIDER_DEFAULT_MODELS[providerType]
  return preferred && models.includes(preferred) ? preferred : models[0] || ''
}
