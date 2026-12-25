/**
 * The system inbox is one list of everything the node has to act on or was told
 * about: invitations waiting for an answer, joins the host has not confirmed
 * yet, notices, and the handled history. This module derives that list from the
 * room directory's raw rows; it holds no React state and does not translate.
 */
import { useEffect, useState } from 'react'
import { eventTicket, type ActiveInvite, type InboxEntry } from './inboxProjection.js'
import type { PairRequestItem, RoomInvite, RoomView, SignedInviteTicket } from './types.js'

export type InboxFilter = 'all' | 'pending' | 'processing' | 'notice' | 'history'
export type InboxCardKind = 'pair_request' | 'invite' | 'pending' | 'notice' | 'history'

export const INBOX_FILTERS: readonly InboxFilter[] = [
  'all',
  'pending',
  'processing',
  'notice',
  'history',
]

const TERMINAL: readonly RoomInvite['status'][] = [
  'joined',
  'declined',
  'expired',
  'revoked',
  'rejected',
]

/** One invitation as the audit panel reads it: the signed ticket and its context. */
export interface InboxTicketView {
  key: string
  ticket: SignedInviteTicket
  name: string
  nodeId: string
  note?: string
  status?: RoomInvite['status']
  room?: RoomView
}

export interface SystemInboxItem {
  key: string
  kind: InboxCardKind
  filter: Exclude<InboxFilter, 'all'>
  /** Lower sorts first: an active retirement, then an invitation about to expire. */
  urgency: number
  timestamp: number
  invite?: RoomInvite
  pairRequest?: PairRequestItem
  entry?: InboxEntry
  room?: RoomView
  ticket?: InboxTicketView
  unreadIds: string[]
  eventIds: string[]
}

export interface InviteCountdown {
  expiresAt: number
  remainingMs: number
  days: number
  hours: number
  minutes: number
  /** An invitation this close to expiry is shown with its deadline before anything else. */
  urgent: boolean
}

const HOUR = 3_600_000
const DAY = 24 * HOUR
const URGENT_MS = DAY

const timeOf = (value: number | string): number =>
  typeof value === 'number' ? value : Date.parse(value) || 0

const ticketKeyOf = (ticket: SignedInviteTicket) => `${ticket.host.node_id}/${ticket.invite_id}`

/** The name a person reads for whoever issued an invitation. */
export function inviterName(ticket: SignedInviteTicket) {
  return ticket.inviter_actor || ticket.inviter_node_id
}

/** The short node identifier shown next to the inviter's name. */
export function shortNodeId(nodeId: string) {
  return nodeId.length > 11 ? `${nodeId.slice(0, 11)}…` : nodeId
}

export function inviteCountdown(expiresAt: string, now: number): InviteCountdown | undefined {
  const end = Date.parse(expiresAt)
  if (!Number.isFinite(end)) return undefined
  const remainingMs = end - now
  if (remainingMs <= 0) return undefined
  const minutes = Math.floor(remainingMs / 60_000)
  return {
    expiresAt: end,
    remainingMs,
    days: Math.floor(minutes / 1440),
    hours: Math.floor((minutes % 1440) / 60),
    minutes: minutes % 60,
    urgent: remainingMs <= URGENT_MS,
  }
}

/** A readable slice of the host's Ed25519 public key, grouped for comparison by eye. */
export function hostKeyFingerprint(publicKey: string) {
  return (publicKey.match(/.{1,4}/g) ?? []).slice(0, 5).join(' ')
}

/** When a handled record was written, as a relative label in the reader's locale. */
export function relativeTime(value: number | string, locale: string, now: number) {
  const time = timeOf(value)
  const elapsed = now - time
  if (!time || elapsed < 0) return undefined
  const minutes = Math.floor(elapsed / 60_000)
  if (minutes < 1) return undefined
  const [amount, unit]: [number, Intl.RelativeTimeFormatUnit] =
    minutes < 60
      ? [minutes, 'minute']
      : minutes < 1440
        ? [Math.floor(minutes / 60), 'hour']
        : [Math.floor(minutes / 1440), 'day']
  if (unit === 'day' && amount > 30) return undefined
  try {
    return new Intl.RelativeTimeFormat(locale, { numeric: 'auto' }).format(-amount, unit)
  } catch {
    return undefined
  }
}

function ticketView(
  ticket: SignedInviteTicket,
  extra: { note?: string; status?: RoomInvite['status']; room?: RoomView },
): InboxTicketView {
  return {
    key: ticketKeyOf(ticket),
    ticket,
    name: inviterName(ticket),
    nodeId: ticket.inviter_node_id,
    ...extra,
  }
}

function entryStatus(entry: InboxEntry): RoomInvite['status'] | undefined {
  if (entry.inviteStatus) return entry.inviteStatus
  // Only invitation outcomes read like invitation statuses: a rejected room
  // operation is not a handled invite, so it stays in the notices.
  const ticket = eventTicket(entry.event)
  if (!ticket && entry.event.type !== 'room.invite.result') return undefined
  const status = entry.event.details?.status
  if (typeof status !== 'string') return undefined
  return TERMINAL.find((known) => known === status)
}

/** Which part of the inbox a handled row belongs to. */
function entryFilter(entry: InboxEntry): Exclude<InboxFilter, 'all'> {
  const status = entryStatus(entry)
  if (status === 'pending_join') return 'processing'
  if (status) return 'history'
  if (entry.activeRetirement) return 'notice'
  const declared = entry.event.details?.status
  if (declared === 'pending' || declared === 'pending_join') return 'processing'
  return 'notice'
}

/**
 * Derive the inbox's one ordered list. Nothing is dropped: the filters only
 * narrow what is shown, and every item carries the ids that acknowledge it and
 * the ids that remove its record.
 */
export function buildSystemInbox({
  invites,
  entries,
  pairRequests = [],
  now,
}: {
  invites: readonly ActiveInvite[]
  entries: readonly InboxEntry[]
  pairRequests?: readonly PairRequestItem[]
  now: number
}) {
  const items: SystemInboxItem[] = []
  const tickets = new Map<string, InboxTicketView>()
  for (const request of pairRequests) {
    const expired = request.status === 'pending' && Date.parse(request.expiresAt) <= now
    const effectiveStatus = expired ? 'expired' : request.status
    const isPending = effectiveStatus === 'pending'
    items.push({
      key: `pair:${request.requestId}`,
      kind: 'pair_request',
      filter: isPending ? 'pending' : 'history',
      urgency: isPending ? 1 : 5,
      timestamp: timeOf(request.createdAt),
      pairRequest: { ...request, status: effectiveStatus },
      unreadIds: [],
      eventIds: [],
    })
  }
  for (const { invite, room, unreadIds, eventIds } of invites) {
    const { ticket } = invite
    const pendingJoin = invite.status === 'pending_join'
    const countdown = inviteCountdown(ticket.expires_at, now)
    const view = ticketView(ticket, {
      ...(invite.inviter_note ? { note: invite.inviter_note } : {}),
      status: invite.status,
      ...(room ? { room } : {}),
    })
    tickets.set(view.key, view)
    items.push({
      key: `watch:${view.key}`,
      kind: pendingJoin ? 'pending' : 'invite',
      filter: pendingJoin ? 'processing' : 'pending',
      urgency: pendingJoin ? 3 : countdown?.urgent ? 1 : 2,
      timestamp: timeOf(ticket.issued_at),
      invite,
      ...(room ? { room } : {}),
      ticket: view,
      unreadIds: [...unreadIds],
      eventIds: [...eventIds],
    })
  }
  for (const entry of entries) {
    const raw = eventTicket(entry.event)
    const ticket =
      raw &&
      typeof raw.invite_id === 'string' &&
      typeof raw.expires_at === 'string' &&
      typeof raw.host === 'object' &&
      raw.host !== null &&
      typeof (raw.host as { node_id?: unknown }).node_id === 'string'
        ? (raw as unknown as SignedInviteTicket)
        : undefined
    const status = entryStatus(entry)
    const filter = entryFilter(entry)
    const note = entry.event.details?.inviter_note
    const view = ticket
      ? ticketView(ticket, {
          ...(typeof note === 'string' && note ? { note } : {}),
          ...(status ? { status } : {}),
          ...(entry.room ? { room: entry.room } : {}),
        })
      : undefined
    if (view) tickets.set(view.key, view)
    items.push({
      key: `row:${entry.event.id}`,
      kind: filter === 'history' ? 'history' : 'notice',
      filter,
      urgency: filter === 'history' ? 5 : 4,
      timestamp: timeOf(entry.event.timestamp),
      entry,
      ...(entry.room ? { room: entry.room } : {}),
      ...(view ? { ticket: view } : {}),
      unreadIds: [...entry.unreadIds],
      eventIds: [...entry.eventIds],
    })
  }
  items.sort((left, right) => left.urgency - right.urgency || right.timestamp - left.timestamp)
  const counts: Record<InboxFilter, number> = {
    all: items.length,
    pending: 0,
    processing: 0,
    notice: 0,
    history: 0,
  }
  for (const item of items) counts[item.filter]++
  const unreadIds = items.flatMap((item) => item.unreadIds)
  return { items, counts, tickets, unreadIds }
}

/** The records a batch action can remove: everything already handled. */
export function historyIds(items: readonly SystemInboxItem[]) {
  return items.filter((item) => item.filter === 'history').flatMap((item) => item.eventIds)
}

export function isTicketActive(view: InboxTicketView | undefined, now: number) {
  if (!view) return false
  if (view.status && TERMINAL.includes(view.status)) return false
  return Date.parse(view.ticket.expires_at) > now
}

/**
 * Deadlines and relative timestamps are read from a clock that ticks slowly: the
 * inbox shows days and hours, so a minute's granularity is enough to keep it true.
 */
export function useInboxClock(intervalMs = 30_000) {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), intervalMs)
    return () => clearInterval(timer)
  }, [intervalMs])
  return now
}
