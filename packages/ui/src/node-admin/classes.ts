import governanceCss from './governance.module.css'
import settingsCss from './settings.module.css'
import workbenchCss from './workbench.module.css'

type ClassPart = string | false | null | undefined | readonly ClassPart[]

const classes: Record<string, string> = {
  ...governanceCss,
  ...settingsCss,
  ...workbenchCss,
}

/** Resolve the node-admin's own class names through its CSS Modules. */
export function adminClass(...parts: ClassPart[]): string {
  const out: string[] = []
  const add = (part: ClassPart): void => {
    if (!part) return
    if (typeof part === 'string') {
      for (const token of part.split(/\s+/)) if (token) out.push(classes[token] ?? token)
      return
    }
    for (const item of part) add(item)
  }
  for (const part of parts) add(part)
  return out.join(' ')
}
