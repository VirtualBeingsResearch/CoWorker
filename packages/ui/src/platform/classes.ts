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

const classes: Record<string, string> = {
  ...platformCss,
  ...baseCss,
  ...shellCss,
  ...catalogCss,
  ...marksCss,
  ...statesCss,
  ...pageCss,
  ...formsCss,
  ...searchCss,
  ...cardsCss,
  ...chatCss,
  ...boardCss,
  ...editorCss,
  ...migrationCss,
  ...accountsCss,
  ...onboardingCss,
  ...workitemCss,
  ...markdownCss,
}

/** Resolve the platform's own class names through its CSS Modules. */
export function pwClass(...parts: ClassPart[]): string {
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
