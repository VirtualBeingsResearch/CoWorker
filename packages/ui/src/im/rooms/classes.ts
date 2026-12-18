import css from './styles.module.css'
import layoutCss from '../conversationLayout.module.css'
import listCss from '../conversationList.module.css'
import hostCss from '../host.module.css'

type ClassPart = string | false | null | undefined | readonly ClassPart[]

/** Resolve the IM surface's class names through its CSS Modules, including rooms. */
export function roomClass(...parts: ClassPart[]): string {
  const out: string[] = []
  const add = (part: ClassPart): void => {
    if (!part) return
    if (typeof part === 'string') {
      for (const token of part.split(/\s+/)) {
        if (!token) continue
        const resolved = new Set<string>()
        for (const source of [css, layoutCss, listCss, hostCss]) {
          for (const name of (source[token] ?? '').split(/\s+/)) if (name) resolved.add(name)
        }
        // Keep the readable token as an inert compatibility hook: CSS is bound
        // to the hashed classes, while callers and tests may still select it.
        out.push(resolved.size ? [...resolved, token].join(' ') : token)
      }
      return
    }
    for (const item of part) add(item)
  }
  for (const part of parts) add(part)
  return out.join(' ')
}

/** One matching class selector for a token, for DOM lookups inside the IM surface. */
export function roomSelector(token: string): string {
  const first = roomClass(token).split(/\s+/).find(Boolean) ?? token
  return `.${first.replace(/[^\w-]/g, '\\$&')}`
}
