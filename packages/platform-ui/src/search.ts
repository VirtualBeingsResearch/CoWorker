/*
 * Looking for something across everything the account's Spaces hold: what is
 * typed, where it is found in what was found, and in what order it is shown.
 *
 * Nothing here asks a host anything. The searching itself is a host's — every
 * word must appear, and what the account may not see is left out before it is
 * answered — and is asked once per Space, all at once.
 */
import type { SearchHitView, SpaceView } from './types.js'

/** How much is asked of each Space: a palette shows a handful, and more is kept for a narrower question. */
export const SEARCH_EACH = 8

/** Something found, and the Space it is in. */
export interface Found {
  space: SpaceView
  hit: SearchHitView
}

/** The words of what was typed, as they were typed; nothing that is only blank. */
export const wordsOf = (q: string): string[] => q.trim().split(/\s+/).filter(Boolean)

/** A stretch of a title, and whether it is one of the words looked for. */
export interface Part {
  text: string
  match: boolean
}

/**
 * Where the words typed are in a title. The longest word is looked for first,
 * so that a word that contains another is marked whole; a letter's case does
 * not matter; and what was already marked is not marked again.
 */
export function partsOf(title: string, q: string): Part[] {
  const words = [...new Set(wordsOf(q))].sort((a, b) => b.length - a.length)
  if (!words.length || !title) return title ? [{ text: title, match: false }] : []
  const marked = new Array<boolean>(title.length).fill(false)
  const lower = title.toLowerCase()
  for (const word of words) {
    const looked = word.toLowerCase()
    for (
      let from = lower.indexOf(looked);
      from >= 0;
      from = lower.indexOf(looked, from + looked.length)
    ) {
      for (let at = from; at < from + looked.length; at += 1) marked[at] = true
      if (looked.length === 0) break
    }
  }
  const parts: Part[] = []
  for (let at = 0; at < title.length;) {
    const match = marked[at] === true
    let end = at + 1
    while (end < title.length && marked[end] === match) end += 1
    const last = parts.at(-1)
    if (last && last.match === match) last.text += title.slice(at, end)
    else parts.push({ text: title.slice(at, end), match })
    at = end
  }
  return parts
}

/**
 * A piece of work is found once. Its body is a document that carries the
 * work's own title, and the host finds that too; opening it is the work's,
 * so the document is left out where the work itself was found beside it.
 */
export const onceEach = (from: readonly Found[]): Found[] => {
  const works = new Set(
    from.flatMap((one) =>
      one.hit.module === 'work' ? [`${one.space.space_id}\u0000${one.hit.title}`] : [],
    ),
  )
  return from.filter(
    (one) => one.hit.module !== 'doc' || !works.has(`${one.space.space_id}\u0000${one.hit.title}`),
  )
}

/**
 * What was found, in the order it is shown: the Space being shown first, then
 * the others in the order the account holds them; in each, the newest first —
 * as the host answered them. The sort keeps what is equal where it was, so
 * nothing of that order is lost.
 */
export function shown(from: readonly Found[], now: string | undefined): Found[] {
  const here = (found: Found): number => Number(found.space.space_id === now)
  return onceEach(from).sort((a, b) => here(b) - here(a))
}

/** What is typed, as a host is asked it: the blank at either end is not a word. */
export const askedOf = (typed: string): string => typed.trim()
