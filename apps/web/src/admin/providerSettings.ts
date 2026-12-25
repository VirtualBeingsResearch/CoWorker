import { type SelectOption, type SelectEntry } from '@coworker/ui/primitives'
import type { Json } from './settings/types'
import { t } from '../i18n/admin'

const PROVIDER_LABELS: Record<string, string> = {
  anthropic: 'Anthropic',
  openai: 'OpenAI',
  deepseek: 'DeepSeek',
  qwen: '通义千问',
  zhipu: '智谱 GLM',
  minimax: 'MiniMax',
  'opencode-go': 'OpenCode Go',
  openai_compatible: '通用 OpenAI 兼容',
  anthropic_compatible: '通用 Anthropic 兼容',
  openai_responses_compatible: '通用 OpenAI Responses 兼容',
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
  featured: '常用供应商',
  builtin: '更多内置供应商',
  generic: '通用兼容协议',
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
  '': 'Provider 默认',
  none: '关闭思考',
  minimal: '极低',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '极高',
  max: '最高',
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

export const thinkingEffortOptions = (): SelectOption[] =>
  THINKING_EFFORT_OPTIONS.map((level) => ({
    value: level,
    label: t(THINKING_EFFORT_LABELS[level] || level),
  }))

export const providerOptions = (names: string[]): SelectOption[] =>
  names.map((name) => ({ value: name, label: name }))

function providerTypeLabel(item: Json) {
  const type = String(item.type)
  return t(PROVIDER_LABELS[type] || item.label || type)
}

export function providerTypeSelectEntries(
  descriptors: Json[],
  currentValue: string,
): SelectEntry[] {
  const known = new Set(descriptors.map((item: Json) => String(item.type)))
  const option = (item: Json): SelectOption => ({
    value: String(item.type),
    label: providerTypeLabel(item),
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
