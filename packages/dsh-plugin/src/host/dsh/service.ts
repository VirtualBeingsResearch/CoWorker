import type { DshContext } from './types.js'

/**
 * Read a Cordis service without declaring it as a hard injection.
 *
 * Cordis exposes undeclared services through throwing property accessors; the
 * optional capabilities this plugin reads (LLM, attachments, tools, presets)
 * must never make the whole plugin fail to activate when a profile omits them.
 */
export function serviceOf<T>(ctx: DshContext, name: string): T | undefined {
  try {
    return ctx.get<T>(name)
  } catch {
    return undefined
  }
}
