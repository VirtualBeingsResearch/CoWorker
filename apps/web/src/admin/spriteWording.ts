/**
 * The console's own wording for sprite enums and for refusals the server
 * names by code. Separated from `sprites.ts`, which stays import-free so it
 * can be tested straight from Node.
 */
import { AdminApiError } from '../api/client'
import type { TranslateFn } from '../i18n/admin'
import { SPRITE_ERROR_TEXT } from './sprites'

/** The label of an enum value in the console's language; an unknown value is shown as it came. */
export function spriteEnumLabel(
  labels: Record<string, string>,
  value: unknown,
  t: TranslateFn,
): string {
  const key = String(value ?? '')
  return labels[key] ? t(labels[key]) : key || '—'
}

/**
 * The message of a failed request. A refusal the server named by code is worded
 * in the console's language: the server's own message follows the server's.
 */
export function spriteErrorText(error: unknown, fallback: string, t: TranslateFn): string {
  if (error instanceof AdminApiError && error.code) {
    const template = SPRITE_ERROR_TEXT[error.code]
    if (template) {
      const params: Record<string, string | number> = {}
      for (const [key, value] of Object.entries(error.params)) {
        if (typeof value === 'string' || typeof value === 'number') params[key] = value
      }
      return t(template, params)
    }
  }
  return error instanceof Error && error.message ? error.message : fallback
}
