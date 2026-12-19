import platformCss from './platform.module.css'
import baseCss from './base.module.css'
import shellCss from './shell.module.css'
import catalogCss from './catalog.module.css'
import marksCss from './marks.module.css'
import statesCss from './states.module.css'
import pageCss from './page.module.css'
import formsCss from './forms.module.css'
import searchCss from './search.module.css'
import cardsCss from './cards.module.css'
import chatCss from './chat.module.css'
import boardCss from './board.module.css'
import editorCss from './editor.module.css'
import migrationCss from './migration.module.css'
import accountsCss from './accounts.module.css'
import onboardingCss from './onboarding.module.css'
import workitemCss from './workitem.module.css'
import markdownCss from './markdown.module.css'

type ClassPart = string | false | null | undefined | readonly ClassPart[]

const sources: Record<string, string>[] = [
  platformCss,
  baseCss,
  shellCss,
  catalogCss,
  marksCss,
  statesCss,
  pageCss,
  formsCss,
  searchCss,
  cardsCss,
  chatCss,
  boardCss,
  editorCss,
  migrationCss,
  accountsCss,
  onboardingCss,
  workitemCss,
  markdownCss,
]

const classes = new Map<string, string>()
for (const source of sources) {
  for (const [token, value] of Object.entries(source)) {
    const names = new Set((classes.get(token) ?? '').split(/\s+/).filter(Boolean))
    for (const name of value.split(/\s+/)) if (name) names.add(name)
    if (names.size) classes.set(token, [...names].join(' '))
  }
}

/** Resolve the platform's own class names through its CSS Modules. */
export function pwClass(...parts: ClassPart[]): string {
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
