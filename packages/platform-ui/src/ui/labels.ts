/*
 * What the host calls things, in the words of the page. The host answers with
 * the names it keeps — a state, a priority, a kind of work — and the page
 * says them in the language being read when they are ones it has words for.
 * Anything else is said as the host wrote it: a state a project made up is
 * its own, and is not translated into something it is not.
 */
import { hasWord, tr } from '../strings.js'

const GROUPS = ['status', 'priority', 'type', 'category'] as const

/** The page's word for what the host wrote, when it has one. */
export function stateName(word: string): string {
  for (const group of GROUPS) {
    const key = `platform.ui.work.${group}.${word}`
    if (hasWord(key)) return tr(key)
  }
  return word
}
