import en from '../../locale/en.json' with { type: 'json' }
import zh from '../../locale/zh.json' with { type: 'json' }
import type { ClientContext } from './types.js'

type Dictionary = Record<string, string>

const EN = en.ui as Dictionary
const ZH = zh.ui as Dictionary

export const dictionaries: Record<string, Dictionary> = { en: EN, zh: ZH }

export function normalizeLocale(active: string): 'en' | 'zh' {
  return active.toLowerCase().startsWith('zh') ? 'zh' : 'en'
}

export function translate(
  active: string,
  key: string,
  vars?: Record<string, string | number>,
): string {
  const dictionary = normalizeLocale(active) === 'zh' ? ZH : EN
  let value = dictionary[key] ?? EN[key] ?? key
  if (vars) {
    for (const [name, replacement] of Object.entries(vars)) {
      value = value.replaceAll(`{${name}}`, String(replacement))
    }
  }
  return value
}

export function translatorFor(
  ctx: ClientContext,
): (key: string, vars?: Record<string, string | number>) => string {
  return (key, vars) => translate(ctx.locale.getLocale().active, key, vars)
}

export function roleLabel(
  t: (key: string, vars?: Record<string, string | number>) => string,
  actor: string,
): string {
  if (actor === 'user') return t('roles.user')
  if (actor === 'main') return t('roles.main')
  if (actor === 'peer') return t('roles.peer')
  if (actor.includes('@cw_') || actor.includes('@a2a_')) return t('roles.peer')
  if (actor.startsWith('sprite:')) return `${t('roles.sprite')} · ${actor.slice(7)}`
  if (actor.startsWith('bubble:')) return `${t('roles.bubble')} · ${actor.slice(7)}`
  if (actor.startsWith('local_agent:')) {
    return `${t('roles.localAgent')} · ${actor.slice('local_agent:'.length)}`
  }
  return actor
}
