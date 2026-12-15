/*
 * What the host calls things, in the words of the page. The host answers with
 * the names it keeps — a state, a priority, a kind of work — and the page
 * says them in the language being read when they are ones it has words for.
 * Anything else is said as the host wrote it: a state a project made up is
 * its own, and is not translated into something it is not.
 */
import type { Translate } from '../../i18n.js'
import type { WorkflowView } from '../types.js'

const GROUPS = ['status', 'priority', 'type', 'category'] as const

/** The page's word for what the host wrote, when it has one. */
export function stateName(tr: Translate, word: string): string {
  for (const group of GROUPS) {
    const key = `platform.ui.work.${group}.${word}`
    const translated = tr(key)
    if (translated !== key) return translated
  }
  return word
}

/** A state of a project's workflow: its id, the kind of state it is, and what the page calls it. */
export interface StateSaid {
  id: string
  category: string
  label: string
}

/** The page's own word for a state of that id, among its words for states — and for nothing else, such as a priority a state's id may happen to spell. */
function stateWord(tr: Translate, id: string): string {
  for (const group of ['status', 'category'] as const) {
    const key = `platform.ui.work.${group}.${id}`
    const translated = tr(key)
    if (translated !== key) return translated
  }
  return id
}

/**
 * The states of a project's workflow, in the order the project keeps them. A
 * state is called what the project calls it; one the project calls nothing is
 * called by the page's own word for a state of that id, when the page has
 * one, and by its id otherwise — never by the name of a word.
 */
export function statesOf(tr: Translate, workflow: WorkflowView | undefined): StateSaid[] {
  return (workflow?.states ?? []).map((state) => ({
    id: state.id,
    category: state.category,
    label: state.name?.trim() || stateWord(tr, state.id),
  }))
}

/** What the page calls the state an item is in, among those of its project. */
export const stateCalled = (tr: Translate, states: readonly StateSaid[], id: string): string =>
  states.find((one) => one.id === id)?.label ?? stateWord(tr, id)
