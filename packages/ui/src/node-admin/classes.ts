import governanceCss from './governance.module.css'
import settingsCss from './settings.module.css'
import workbenchCss from './workbench.module.css'

type ClassPart = string | false | null | undefined | readonly ClassPart[]

const sources: Record<string, string>[] = [governanceCss, settingsCss, workbenchCss]

const classes = new Map<string, string>()
for (const source of sources) {
  for (const [token, value] of Object.entries(source)) {
    const names = new Set((classes.get(token) ?? '').split(/\s+/).filter(Boolean))
    for (const name of value.split(/\s+/)) if (name) names.add(name)
    if (names.size) classes.set(token, [...names].join(' '))
  }
}

/** Resolve the node-admin's own class names through its CSS Modules. */
export function adminClass(...parts: ClassPart[]): string {
  const out: string[] = []
  const add = (part: ClassPart): void => {
    if (!part) return
    if (typeof part === 'string') {
      for (const token of part.split(/\s+/)) if (token) out.push(classes.get(token) ?? token)
      return
    }
    for (const item of part) add(item)
  }
  for (const part of parts) add(part)
  return out.join(' ')
}
