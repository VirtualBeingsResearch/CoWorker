/*
 * What the interface works out for itself: nothing here asks anything of a
 * host, and nothing here reads a page. It is what a page shows of what it was
 * answered, worked out in a way a test can read.
 */
import { parseUri } from './uri.js'
import { parseCanonicalUri } from './canonicalUri.js'
import { safeChatHref } from '../patterns/chatMarkdown.js'
import type {
  ChatMessageView,
  ChatPageView,
  InboxItemView,
  ProjectInfoView,
  WorkItemView,
} from './types.js'

/** The order the workflow's categories are shown in, wherever a project puts them. */
export const CATEGORIES = [
  'backlog',
  'todo',
  'in_progress',
  'in_review',
  'done',
  'canceled',
] as const

/** `@nick@team-a.com`: what a person is called by, from the handle and the domain. */
export const addressOf = (account: { handle: string; home_domain: string }): string =>
  `@${account.handle}@${account.home_domain}`

/**
 * The id a Tag is given from its name when the name has one in it: its
 * letters and digits, in small letters, with a dash where anything else
 * stood. A name with none in it gives no id at all — and then the host makes
 * one, rather than every such name in a Space being given the same one.
 */
export function tagIdOf(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32)
    .replace(/-+$/, '')
}

/** The first letter of a name, as an avatar shows it when there is no picture. */
export const initialsOf = (name: string): string => {
  const word = name.trim()
  if (!word) return '?'
  const first = Array.from(word)[0] ?? '?'
  return first.toUpperCase()
}

/** One of a fixed set of hues for an avatar, from the id alone. It says nothing about who anybody is. */
export const hueOf = (id: string): number => {
  let sum = 0
  for (const letter of id) sum = (sum * 31 + letter.charCodeAt(0)) >>> 0
  return sum % 12
}

/** A size in bytes, in the units a person reads. */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  const at = Math.min(units.length - 1, Math.floor(Math.log(bytes || 1) / Math.log(1024)))
  const value = bytes / 1024 ** at
  return `${at === 0 ? value : value >= 100 ? value.toFixed(0) : value.toFixed(1)} ${units[at]}`
}

/** How long ago something was, in the few words a list shows. */
export function agoOf(
  at: string | null | undefined,
  now: number,
  words: { justNow: string; minutesAgo: string; hoursAgo: string; daysAgo: string; on: string },
): string {
  const then = at ? Date.parse(at) : Number.NaN
  if (!Number.isFinite(then)) return ''
  const ms = Math.max(0, now - then)
  const minutes = Math.floor(ms / 60_000)
  if (minutes < 1) return words.justNow
  if (minutes < 60) return words.minutesAgo.replace('{{n}}', String(minutes))
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return words.hoursAgo.replace('{{n}}', String(hours))
  const days = Math.floor(hours / 24)
  if (days < 7) return words.daysAgo.replace('{{n}}', String(days))
  const day = new Date(then)
  return `${words.on} ${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, '0')}-${String(
    day.getDate(),
  ).padStart(2, '0')}`
}

/** A full moment, as the browser of the person reading it writes it. */
export const momentOf = (at: string | null | undefined): string => {
  const then = at ? Date.parse(at) : Number.NaN
  return Number.isFinite(then) ? new Date(then).toLocaleString() : ''
}

/**
 * A link a page may follow: `http:`, `https:` or `mailto:`, the page's own
 * path or fragment, or a canonical platform URI. Anything another scheme —
 * `javascript:`, `data:`, `vbscript:`, or a scheme hidden behind whitespace
 * or entities — is not a link.
 */
export function safeHref(href: string | null | undefined): string | null {
  if (!href) return null
  // Control characters and whitespace are not part of a scheme, and have been used to hide one.
  // eslint-disable-next-line no-control-regex -- the whole point: control characters and spaces are what can hide a scheme
  const cleaned = href.replace(/[\u0000-\u0020\u007f]/g, '')
  const shared = safeChatHref(cleaned)
  if (shared) return shared
  // The same page, or a fragment of it.
  if (/^(#|\/(?!\/))/.test(cleaned)) return cleaned
  if (parseCanonicalUri(cleaned)) return cleaned
  return null
}

/** The document as a person reads it: without the addresses the host puts in front of each block. */
export const withoutBlockMarks = (markdown: string): string =>
  markdown
    .split('\n')
    .filter((line) => !/^<!--\s*(blk:|body_doc:|node:)/.test(line.trim()))
    .join('\n')
    .replace(/^\n+/, '')

export type DiffLine = { op: 'same' | 'del' | 'add'; text: string }

/** What changed from one text to another, line by line: the longest run of lines that did not change is kept. */
export function diffLines(before: string, after: string): DiffLine[] {
  const a = before.split('\n')
  const b = after.split('\n')
  // The length of what is common to the ends of both texts, for every pair of ends.
  const common: number[][] = Array.from({ length: a.length + 1 }, () =>
    new Array<number>(b.length + 1).fill(0),
  )
  for (let i = a.length - 1; i >= 0; i--)
    for (let j = b.length - 1; j >= 0; j--)
      common[i]![j] =
        a[i] === b[j]
          ? (common[i + 1]![j + 1] ?? 0) + 1
          : Math.max(common[i + 1]![j]!, common[i]![j + 1]!)
  const out: DiffLine[] = []
  let i = 0
  let j = 0
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      out.push({ op: 'same', text: a[i]! })
      i += 1
      j += 1
    } else if ((common[i + 1]![j] ?? 0) >= (common[i]![j + 1] ?? 0)) {
      out.push({ op: 'del', text: a[i]! })
      i += 1
    } else {
      out.push({ op: 'add', text: b[j]! })
      j += 1
    }
  }
  for (; i < a.length; i++) out.push({ op: 'del', text: a[i]! })
  for (; j < b.length; j++) out.push({ op: 'add', text: b[j]! })
  return out
}

export interface Column {
  category: string
  /** The states of the workflow in this category. */
  states: string[]
  items: WorkItemView[]
  /** The state an item dropped here is moved to, when the workflow lets it; `null` when it does not. */
  targetFor(item: WorkItemView): string | null
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** The board of a project: its items in the columns of its workflow, in the order everyone reads them. */
export function boardOf(project: ProjectInfoView, items: readonly WorkItemView[]): Column[] {
  const workflow = project.project.workflow
  const states = workflow.states ?? []
  const transitions = isRecord(workflow.transitions) ? workflow.transitions : {}
  const order: readonly string[] = [...CATEGORIES, ...states.map((state) => state.category)]
  const categories = [...new Set(states.map((state) => state.category))].sort(
    (a, b) => order.indexOf(a) - order.indexOf(b),
  )
  const column = (category: string): Column => {
    const own = states.filter((state) => state.category === category).map((state) => state.id)
    return {
      category,
      states: own,
      items: items.filter((item) => item.status_category === category),
      targetFor(item) {
        // Dropped where it already is, an item stays in its state; dropped elsewhere, it goes to the first of that column's states the workflow lets it.
        if (own.includes(item.status)) return item.status
        const allowed = Array.isArray(transitions[item.status])
          ? (transitions[item.status] as unknown[])
          : []
        return own.find((state) => allowed.includes(state)) ?? null
      },
    }
  }
  return categories.map(column)
}

export type InboxFilter = 'all' | InboxItemView['category']

export const INBOX_FILTERS: readonly InboxFilter[] = [
  'all',
  'approval',
  'assign_mention',
  'invite_system',
]

/** Notices in the groups the inbox shows them in, newest first. */
export function groupInbox(
  items: readonly InboxItemView[],
  filter: InboxFilter,
): { category: InboxItemView['category']; items: InboxItemView[] }[] {
  const categories = INBOX_FILTERS.filter((c): c is InboxItemView['category'] => c !== 'all')
  return categories
    .map((category) => ({
      category,
      items: items
        .filter((item) => item.category === category && (filter === 'all' || filter === category))
        .sort((a, b) => (a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : 0)),
    }))
    .filter((group) => group.items.length > 0)
}

/** `99+` is the most a badge says. */
export const badgeOf = (count: number): string => (count > 99 ? '99+' : String(count))

/** How many messages of a chat are read at a time, which is the most a host answers. */
export const CHAT_PAGE = 200

/** A chat as the page holds it: what it has read, and where the host says the chat stands. */
export interface ChatStream {
  room: ChatPageView['room']
  messages: ChatMessageView[]
  /** The seq of the newest message read. */
  read: number
  /**
   * The seq of the newest message the host keeps of the chat, when it keeps
   * any. It can be past what was read: a message taken back, or one this
   * account may not read, stands in the chat and is told of by no read.
   */
  latest: number | null
}

const bySeq = (a: ChatMessageView, b: ChatMessageView): number => a.seq - b.seq

/** A chat as it is opened: the newest of what the host keeps. */
export const chatOpened = (page: ChatPageView): ChatStream => ({
  room: page.room,
  messages: [...page.messages],
  read: page.messages.at(-1)?.seq ?? 0,
  latest: page.latest_seq,
})

/** A chat with what came after what it had read. What it held already is held as it was. */
export const chatFollowed = (stream: ChatStream, page: ChatPageView): ChatStream => {
  const known = new Set(stream.messages.map(({ seq }) => seq))
  const arrived = page.messages.filter(({ seq }) => !known.has(seq)).sort(bySeq)
  const latest = Math.max(stream.latest ?? 0, page.latest_seq ?? 0) || null
  // Nothing came, and the chat stands where it stood: what the page holds is what it holds.
  if (!arrived.length && latest === stream.latest) return stream
  return {
    room: page.room,
    messages: [...stream.messages, ...arrived].sort(bySeq),
    read: Math.max(stream.read, arrived.at(-1)?.seq ?? 0),
    latest,
  }
}

/** Where a chat is asked of next: after what was read, or after where the host says it stands. */
export const chatAskedAfter = (stream: ChatStream): number =>
  Math.max(stream.read, stream.latest ?? 0)

/** A chat with something the page itself said, as the host answered it stands in the chat. */
export const chatSaid = (stream: ChatStream, message: ChatMessageView): ChatStream =>
  chatFollowed(stream, {
    uri: '',
    room: stream.room,
    latest_seq: Math.max(stream.latest ?? 0, message.seq),
    messages: [message],
  })

/** Where a place in the interface is written in a page's address, so that it can be come back to. */
export interface Place {
  view:
    'overview' | 'inbox' | 'settings' | 'migration' | 'doc' | 'work' | 'board' | 'drive' | 'room'
  space_id?: string
  /** The address of what is shown, for a page that shows one thing. */
  uri?: string
  /** For a folder that is opened. */
  node_id?: string
}

export const placeOfHash = (hash: string): Place => {
  const parts = hash
    .replace(/^#\/?/, '')
    .split('/')
    .map((part) => decode(part))
  const [view, id, kind, what] = parts
  if (view === 'inbox') return { view: 'inbox' }
  if (view === 'settings') return { view: 'settings' }
  if (view === 'space' && id) {
    if (kind === 'board' && what)
      return { view: 'board', space_id: id, uri: `project:${id}:${what}` }
    if (kind === 'doc' && what) return { view: 'doc', space_id: id, uri: `obj:doc:${id}:${what}` }
    if (kind === 'work' && what)
      return { view: 'work', space_id: id, uri: `obj:work:${id}:${what}` }
    if (kind === 'drive') return { view: 'drive', space_id: id, node_id: what }
    if (kind === 'room' && what) return { view: 'room', space_id: id, uri: `obj:im:${id}:${what}` }
    if (kind === 'migration') return { view: 'migration', space_id: id }
    return { view: 'overview', space_id: id }
  }
  return { view: 'inbox' }
}

export const hashOfPlace = (place: Place): string => {
  switch (place.view) {
    case 'inbox':
      return '#/inbox'
    case 'settings':
      return '#/settings'
    case 'migration':
      return `#/space/${encode(place.space_id ?? '')}/migration`
    case 'overview':
      return place.space_id ? `#/space/${encode(place.space_id)}` : '#/inbox'
    case 'board':
      return `#/space/${encode(place.space_id ?? '')}/board/${encode(idIn(place.uri))}`
    case 'doc':
      return `#/space/${encode(place.space_id ?? '')}/doc/${encode(idIn(place.uri))}`
    case 'work':
      return `#/space/${encode(place.space_id ?? '')}/work/${encode(idIn(place.uri))}`
    case 'drive':
      return `#/space/${encode(place.space_id ?? '')}/drive${place.node_id ? `/${encode(place.node_id)}` : ''}`
    case 'room':
      return `#/space/${encode(place.space_id ?? '')}/room/${encode(idIn(place.uri))}`
  }
}

/** The id at the end of an address, as its kind writes it: the object's own, or the project's. */
const idIn = (uri: string | undefined): string => {
  const address = uri ? parseUri(uri) : null
  if (!address) return ''
  return address.kind === 'project'
    ? (address.project_id ?? '')
    : address.kind === 'proposal'
      ? (address.proposal_id ?? '')
      : (address.object_id ?? '')
}
const encode = (text: string): string => encodeURIComponent(text)
const decode = (text: string | undefined): string => (text ? decodeURIComponent(text) : '')
