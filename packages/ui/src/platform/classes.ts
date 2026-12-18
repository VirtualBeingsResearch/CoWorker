import css from './platform.module.css'
import markdownCss from './markdown.module.css'
import migrationCss from './migration.module.css'
import onboardingCss from './onboarding.module.css'
import workitemCss from './workitem.module.css'

type ClassPart = string | false | null | undefined | readonly ClassPart[]

/** Resolve the platform's own class names through its CSS Module. */
export function pwClass(...parts: ClassPart[]): string {
  const out: string[] = []
  const add = (part: ClassPart): void => {
    if (!part) return
    if (typeof part === 'string') {
      for (const token of part.split(/\s+/))
        if (token)
          out.push(
            markdownCss[token] ??
              migrationCss[token] ??
              onboardingCss[token] ??
              workitemCss[token] ??
              css[token] ??
              token,
          )
      return
    }
    for (const item of part) add(item)
  }
  for (const part of parts) add(part)
  return out.join(' ')
}
