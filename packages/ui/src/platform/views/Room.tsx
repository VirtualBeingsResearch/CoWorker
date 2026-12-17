/*
 * A chat of a Space: what was said in it, in the order it was said, and a box
 * to say something with.
 *
 * The words are the host's. `im-proto` keeps them, the platform answers them
 * (`im.messages`), and the page keeps only what it has read. A chat is read
 * again when the host says something changed in its Space, and every few
 * seconds besides: what a member on another node says in the room is told to
 * no event channel, and is found by asking.
 *
 * A chat whose host keeps no plain words of it — one that is sealed end to
 * end — is not read here. Where there is a panel that shows chats, the chat is
 * given to it, by its address; where there is none, the page says where the
 * chat is.
 */
import { pwClass } from '../classes.js'
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type UIEvent,
} from 'react'
import { failureOf, PlatformFailure } from '../failure.js'
import { extractObjectUris } from '../uri.js'
import {
  CHAT_PAGE,
  chatAskedAfter,
  chatFollowed,
  chatOpened,
  chatSaid,
  momentOf,
  type ChatStream,
} from '../models.js'
import { useTr } from '../../i18n.js'

import type { ChatMessageView } from '../types.js'
import { Avatar, Button, EmptyState, Skeleton } from '../../primitives/index.js'
import { Failure } from '../ui/controls.js'
import { ObjectCards } from '../ui/cards.js'
import { ChatElsewhere, HostMark, PageHead } from '../ui/shell.js'
import { PlatformDialog } from '../ui/controls.js'
import { NewWorkItem } from '../ui/dialogs.js'
import { RoomPicker, RoomLinks, roomReferences } from './RoomLinks.js'
import { useDrawerPanels, useLoad, useSurface } from '../surface.js'

/** How often a chat is asked of what came after what it has read. */
const POLL_MS = 5_000
/** How long something said in a chat may be, in characters. */
const SAID_MAX = 8_000
/** How close to the end of a chat the person has to be for it to follow what arrives. */
const AT_END_PX = 48
/** How far apart two messages of one speaker are still shown as one speaking. */
const ONE_SPEAKING_MS = 5 * 60_000

/** What a page has of a chat. */
export type ChatReading =
  | { status: 'loading' }
  | { status: 'ready'; stream: ChatStream; say(text: string): Promise<void> }
  /** The host keeps no plain words of this chat. */
  | { status: 'sealed' }
  | { status: 'failed'; failure: PlatformFailure; again(): void }

interface Opened {
  uri: string
  stream: ChatStream | null
  /** Set when the chat could not be opened, or may be read no longer. */
  failure?: PlatformFailure
}

/**
 * Reads a chat, and reads it again as it changes: when the host says something
 * changed in the Space, and now and then while the page is showing. What was
 * read before stays on the page come what may.
 */
export function useChat(uri: string): ChatReading {
  const { client, space, versions } = useSurface()
  const spaceId = space?.space_id ?? ''
  const count = useCallback(() => versions.get(spaceId), [versions, spaceId])
  const version = useSyncExternalStore(versions.subscribe, count, count)
  const [attempt, setAttempt] = useState(0)
  const [opened, setOpened] = useState<Opened | null>(null)
  // What the page holds, as it stands this moment: read again before anything is added to it.
  const held = useRef<ChatStream | null>(null)
  const reading = useRef(false)

  // Opened: the newest of what the host keeps.
  useEffect(() => {
    let live = true
    held.current = null
    setOpened(null)
    client
      .chat(uri)
      .then(
        (page): Opened => {
          held.current = chatOpened(page)
          return { uri, stream: held.current }
        },
        (error: unknown): Opened => ({ uri, stream: null, failure: failureOf(error) }),
      )
      .then((answer) => {
        if (live) setOpened(answer)
      })
    return () => {
      live = false
    }
  }, [client, uri, attempt])

  const keep = useCallback(
    (next: ChatStream): void => {
      held.current = next
      setOpened((before) => (before && before.uri === uri ? { ...before, stream: next } : before))
    },
    [uri],
  )

  // Asks of what came after what the page holds, until it holds the end of the chat.
  const follow = useCallback(async (): Promise<void> => {
    // One asking at a time: what a second would ask, the first asks already.
    if (reading.current) return
    reading.current = true
    try {
      // A chat that grew by many pages since it was read is still read to its end — and not for ever.
      for (let pages = 0; pages < 20; pages += 1) {
        const now = held.current
        if (!now) return
        const page = await client.chat(uri, chatAskedAfter(now), CHAT_PAGE)
        const next = chatFollowed(now, page)
        if (next !== now) keep(next)
        // A page that is not full is the end of it. A full one may have more behind it — unless
        // the host says the chat stands no further than what the page now holds.
        if (
          page.messages.length < CHAT_PAGE ||
          page.latest_seq === null ||
          page.latest_seq <= next.read
        )
          return
      }
    } catch (error: unknown) {
      // What was read stays on the page. A chat that may be read no longer is said so; one that
      // could not be reached just now is asked again in a moment.
      const failure = failureOf(error)
      if (failure.kind === 'forbidden' || failure.kind === 'missing' || failure.kind === 'auth')
        setOpened((before) => (before && before.uri === uri ? { ...before, failure } : before))
    } finally {
      reading.current = false
    }
  }, [client, uri, keep])

  // Whether there is a chat to read again — and not the chat itself, which is another thing each time it is read.
  const ready = opened?.uri === uri && opened.stream !== null && opened.failure === undefined
  useEffect(() => {
    if (!ready) return
    void follow()
    // Now and then besides: what is said in the room by another node is told to no channel.
    const tick = (): void => {
      if (document.visibilityState === 'visible') void follow()
    }
    const timer = window.setInterval(tick, POLL_MS)
    document.addEventListener('visibilitychange', tick)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', tick)
    }
  }, [follow, ready, version])

  const say = useCallback(
    async (text: string): Promise<void> => {
      const message = await client.say(uri, text)
      const now = held.current
      if (now) keep(chatSaid(now, message))
    },
    [client, uri, keep],
  )

  const failed = opened?.uri === uri ? opened.failure : undefined
  // A host that keeps no plain words of a chat says what is missing; the words are not had any other way here.
  if (
    failed?.code === 'host_capability_unavailable' &&
    failed.details['capability'] === 'im.history'
  )
    return { status: 'sealed' }
  if (failed) return { status: 'failed', failure: failed, again: () => setAttempt((by) => by + 1) }
  if (opened?.uri !== uri || !opened.stream) return { status: 'loading' }
  if (opened.stream.room.security_tier === 'tier2_e2ee') return { status: 'sealed' }
  return { status: 'ready', stream: opened.stream, say }
}

/** A message, and the one before it: whether the speaker goes on speaking. */
const goesOn = (before: ChatMessageView | undefined, message: ChatMessageView): boolean =>
  !!before &&
  before.actor_id === message.actor_id &&
  Date.parse(message.at) - Date.parse(before.at) < ONE_SPEAKING_MS

/** The day a message was said, as the person reads days; '' when the host said nothing of when. */
const dayOf = (at: string, locale: string): string => {
  const then = Date.parse(at)
  return Number.isFinite(then) ? new Date(then).toLocaleDateString(locale) : ''
}

/** The clock time a message was said, in the person's own hours. */
const timeOf = (at: string, locale: string): string => {
  const then = Date.parse(at)
  return Number.isFinite(then)
    ? new Date(then).toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' })
    : ''
}

/** What was said, shown from the end of it: the chat follows what arrives while the person is at its end, and stays where they scrolled otherwise. */
export function Timeline({
  stream,
  nameOf,
  mine,
  actions,
  locale,
  renderCards,
}: {
  stream: ChatStream
  nameOf: (accountId: string) => string
  actions?: (message: ChatMessageView) => ReactNode
  mine: string
  locale: string
  /** Optional renderer for inline object URIs referenced in a message. */
  renderCards?: (uris: string[]) => ReactNode
}) {
  const tr = useTr()
  const box = useRef<HTMLDivElement>(null)
  const atEnd = useRef(true)
  const shown = useRef(false)
  const [away, setAway] = useState(false)
  const toEnd = (): void => {
    const element = box.current
    if (element) element.scrollTop = element.scrollHeight
  }
  const scrolled = (event: UIEvent<HTMLElement>): void => {
    const element = event.currentTarget
    atEnd.current = element.scrollHeight - element.scrollTop - element.clientHeight < AT_END_PX
    setAway(!atEnd.current)
  }
  useEffect(() => {
    // The first of it is shown from its end; what arrives after is followed only from there.
    if (!shown.current) {
      shown.current = true
      return toEnd()
    }
    if (atEnd.current) toEnd()
  }, [stream.messages])
  if (stream.messages.length === 0)
    return (
      <div className={pwClass('pw-chat-scroll')}>
        <EmptyState message={tr('platform.ui.room.empty')} />
      </div>
    )
  // Whether anything was said before what is shown: the host answers the newest, and a chat may stand further back.
  const earlier = stream.messages[0]!.seq > 1
  return (
    <div className={pwClass('pw-chat-scroll')}>
      <div
        className={pwClass('pw-chat-timeline')}
        data-cw-chat-timeline
        role="log"
        aria-label={tr('platform.ui.room.messages')}
        ref={box}
        onScroll={scrolled}
      >
        {earlier && (
          <p className={pwClass('pw-chat-note pw-muted')}>{tr('platform.ui.room.earlier')}</p>
        )}
        {stream.messages.map((message, at) => {
          const before = stream.messages[at - 1]
          const day = dayOf(message.at, locale)
          const own = message.actor_id === mine
          const named = message.actor_name || nameOf(message.actor_id)
          const refs = renderCards ? extractObjectUris(message.text) : []
          return (
            <div key={message.seq} data-pw-chat-seq={message.seq}>
              {actions?.(message)}
              {day && day !== (before ? dayOf(before.at, locale) : '') && (
                <p className={pwClass('pw-chat-day pw-muted')}>{day}</p>
              )}
              {!goesOn(before, message) && (
                <div className={pwClass('pw-chat-who')}>
                  <Avatar name={named} id={message.actor_id} />
                  <span className={pwClass('pw-chat-name')}>{named}</span>
                  {own && <span className={pwClass('pw-muted')}>{tr('platform.ui.room.you')}</span>}
                  <time className={pwClass('pw-muted pw-small')} dateTime={message.at}>
                    {timeOf(message.at, locale)}
                  </time>
                </div>
              )}
              <p
                className={pwClass(`pw-chat-text${own ? ' pw-chat-mine' : ''}`)}
                data-pw-chat-message={message.message_id ?? message.seq}
                data-pw-mine={own ? 'true' : undefined}
                title={momentOf(message.at)}
              >
                {message.text}
              </p>
              {refs.length > 0 && renderCards && (
                <div className={pwClass('pw-chat-cards')} data-pw-chat-cards>
                  {renderCards(refs)}
                </div>
              )}
            </div>
          )
        })}
      </div>
      {away && (
        <button
          type="button"
          className={pwClass('pw-btn pw-btn-default pw-btn-sm pw-chat-new')}
          onClick={toEnd}
        >
          {tr('platform.ui.room.newMessages')}
        </button>
      )}
    </div>
  )
}

/** A box to say something with. Enter says it, as in a chat; Shift+Enter starts a new line. */
function Composer({ say }: { say: (text: string) => Promise<void> }) {
  const tr = useTr()
  const { space, accounts, offline, me, versions } = useSurface()
  const [text, setText] = useState('')
  const [picking, setPicking] = useState(false)
  const field = useRef<HTMLTextAreaElement>(null)
  const unavailable = offline || (accounts && accounts.inSpace(space?.space_id)?.state !== 'live')
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<PlatformFailure | null>(null)
  const uncertain = failure?.code === 'response_lost'
  const checkHistory = () => {
    if (space) versions.bump(space.space_id)
    void accounts?.refresh()
  }
  const send = (): void => {
    const words = text.trim()
    if (!words || busy || unavailable || uncertain) return
    setFailure(null)
    setBusy(true)
    say(words)
      .then(() => setText((before) => (before === text ? '' : before)))
      .catch((error: unknown) => setFailure(failureOf(error)))
      .finally(() => setBusy(false))
  }
  const pressed = (event: ReactKeyboardEvent<HTMLTextAreaElement>): void => {
    // The Enter of an input method chooses a candidate, and says nothing.
    if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return
    event.preventDefault()
    send()
  }
  return (
    <>
      {picking && space && (
        <RoomPicker
          spaceId={space.space_id}
          close={() => setPicking(false)}
          insert={(uri) => {
            const draft = text.trimEnd()
            setText(`${draft}${draft ? '\n' : ''}${uri}`)
            setPicking(false)
            requestAnimationFrame(() => field.current?.focus())
          }}
          remaining={SAID_MAX - text.trimEnd().length - (text.trim() ? 1 : 0)}
        />
      )}
      <form
        className={pwClass('pw-say pw-chat-say')}
        data-cw-chat-say
        onSubmit={(event) => {
          event.preventDefault()
          send()
        }}
      >
        <textarea
          ref={field}
          value={text}
          rows={2}
          maxLength={SAID_MAX}
          placeholder={tr('platform.ui.room.placeholder')}
          aria-label={tr('platform.ui.room.placeholder')}
          data-pw-chat-text
          onChange={(event) => setText(event.target.value)}
          onKeyDown={pressed}
        />
        <Button
          size="sm"
          variant="ghost"
          data-pw-insert
          onClick={() => setPicking(true)}
          disabled={busy || !!unavailable || uncertain}
        >
          ＋ {tr('platform.ui.context.insert')}
        </Button>
        <span className={pwClass('pw-muted pw-small pw-sender')}>
          {me.account.handle}@{me.account.home_domain} · {space?.host_domain}
        </span>
        <Button
          variant="primary"
          size="sm"
          type="submit"
          disabled={busy || !!unavailable || uncertain || !text.trim()}
          data-pw-chat-send
        >
          {tr('platform.ui.room.send')}
        </Button>
        {failure && (
          <p className={pwClass('pw-error')} role="alert">
            {uncertain
              ? tr('platform.ui.context.unknown')
              : failure.kind === 'offline'
                ? tr('platform.ui.state.offline')
                : failure.message}
            {uncertain && (
              <>
                <Button size="sm" disabled={offline} onClick={checkHistory}>
                  {tr('platform.ui.context.refresh')}
                </Button>
                <Button size="sm" onClick={() => setFailure(null)}>
                  {tr('platform.ui.context.checked')}
                </Button>
              </>
            )}
          </p>
        )}
      </form>
    </>
  )
}

/**
 * A chat. The page shows it itself; a chat it cannot read is given, by its
 * address, to the panel that shows chats where there is one.
 */
export function Room({ uri }: { uri: string }) {
  const tr = useTr()
  const { client, space, go, nameOf, me, locale, openRoom, offline, accounts } = useSurface()
  const spaceId = space?.space_id ?? ''
  const chat = useChat(uri)
  // The chat's name and what the account holds in it, as the resource column reads them.
  const tree = useLoad(spaceId, 'tree', () => client.tree(spaceId))
  const room = tree.status === 'ready' ? tree.data.rooms.find((one) => one.uri === uri) : undefined
  const [picked, setPicked] = useState<ChatMessageView | null>(null)
  const [project, setProject] = useState('')
  const [excerpt, setExcerpt] = useState(false)
  const projects =
    tree.status === 'ready'
      ? tree.data.projects.filter((one) => one.permissions?.includes('edit'))
      : []
  const links = useLoad(spaceId, `room-links:${uri}`, () => client.links(uri))
  const live = !offline && (!accounts || accounts.inSpace(spaceId)?.state === 'live')
  const graph = links.status === 'ready' ? links.data : null
  const linkError = links.status === 'failed' ? links.failure : null
  const messages = chat.status === 'ready' ? chat.stream.messages : null
  const related = useMemo(
    () =>
      [
        ...new Set([
          ...(graph?.edges.map((one) => one.other_uri) ?? []),
          ...roomReferences(spaceId, messages ?? []),
        ]),
      ].slice(0, 60),
    [graph, spaceId, messages],
  )
  const details = chat.status === 'ready' ? chat.stream.room : null
  useDrawerPanels(
    useMemo(
      () =>
        details && room
          ? {
              backrefs: {
                label: tr('platform.ui.context.related', { n: related.length }),
                body: (
                  <div className={pwClass('pw-stack')}>
                    <RoomLinks uris={related} loading={!graph && !linkError} />
                    {linkError && <Failure failure={linkError} again={links.again} />}
                  </div>
                ),
              },
              discussion: {
                label: tr('platform.ui.context.roomInfo'),
                body: (
                  <dl className={pwClass('pw-facts')}>
                    <dt>{tr('platform.ui.group.im')}</dt>
                    <dd>{details.name}</dd>
                    <dt>{tr('platform.ui.overview.host')}</dt>
                    <dd>{details.host_node_id}</dd>
                    <dt>{tr('platform.ui.context.access')}</dt>
                    <dd>
                      {tr(
                        !space?.moving && room.permissions?.includes('comment')
                          ? 'platform.ui.context.canSend'
                          : 'platform.ui.room.readOnly',
                      )}
                    </dd>
                  </dl>
                ),
              },
            }
          : {},
      [details, graph, room, linkError, links.again, space?.moving, related],
    ),
  )
  const sealed = chat.status === 'sealed'
  const known = !!room
  useEffect(() => {
    if (sealed && known) openRoom?.(uri)
  }, [sealed, openRoom, uri, known])
  const page = (inside: ReactNode) => (
    <div className={pwClass('pw-page pw-page-chat')} data-pw-page="room" data-pw-uri={uri}>
      {inside}
    </div>
  )
  // A chat that is not among the Space's is not there, whatever else was said of it.
  if (tree.status === 'ready' && !room)
    return page(<EmptyState message={tr('platform.ui.state.missing')} />)
  const shown = chat.status === 'ready' ? chat.stream.room : room
  const head = (
    <PageHead
      crumbs={[
        {
          label: space?.name ?? '',
          go: space ? () => go({ view: 'overview', space_id: space.space_id }) : undefined,
        },
        { label: shown?.name ?? tr('platform.ui.group.im') },
      ]}
      right={
        <>
          {shown && (
            <HostMark
              domain={space?.host_domain ?? ''}
              encrypted={'security_tier' in shown && shown.security_tier === 'tier2_e2ee'}
            />
          )}
          {/* Where a panel shows chats with everything a chat has, the person may go there instead. */}
          {openRoom && !sealed && (
            <Button size="sm" variant="ghost" data-pw-room-elsewhere onClick={() => openRoom(uri)}>
              {tr('platform.ui.room.openElsewhere')}
            </Button>
          )}
        </>
      }
    />
  )
  // Said only where no panel has the chat: where one has, the chat was given to it above.
  if (sealed)
    return page(
      <>
        {head}
        <ChatElsewhere name={shown?.name ?? tr('platform.ui.group.im')} />
      </>,
    )
  if (chat.status === 'failed')
    return page(
      <>
        {head}
        <Failure failure={chat.failure} again={chat.again} />
      </>,
    )
  if (chat.status === 'loading')
    return page(
      <>
        {head}
        <Skeleton rows={6} />
      </>,
    )
  return page(
    <>
      {head}
      {picked &&
        (project ? (
          <NewWorkItem
            project={project}
            source={{ uri, text: picked.text }}
            close={() => {
              setPicked(null)
              setProject('')
            }}
          />
        ) : excerpt ? (
          <Excerpt
            uri={uri}
            text={picked.text}
            close={() => {
              setPicked(null)
              setExcerpt(false)
            }}
          />
        ) : (
          <PlatformDialog title={tr('platform.ui.context.convert')} close={() => setPicked(null)}>
            {projects.map((one) => (
              <Button key={one.uri} onClick={() => setProject(one.uri)}>
                {one.name}
              </Button>
            ))}
          </PlatformDialog>
        ))}
      <Timeline
        actions={(message) =>
          live &&
          !space?.moving && (
            <div className={pwClass('pw-message-actions')}>
              {projects.length > 0 && (
                <Button size="sm" onClick={() => setPicked(message)}>
                  {tr('platform.ui.context.convert')}
                </Button>
              )}
              {tree.status === 'ready' && tree.data.pages.length > 0 && (
                <Button
                  size="sm"
                  onClick={() => {
                    setPicked(message)
                    setExcerpt(true)
                  }}
                >
                  {tr('platform.ui.context.excerpt')}
                </Button>
              )}
            </div>
          )
        }
        stream={chat.stream}
        nameOf={nameOf}
        mine={me.account.account_id}
        locale={locale}
        renderCards={(uris) => <ObjectCards uris={uris} compact />}
      />
      {/* What the account holds in the chat is read with the Space; until then neither box nor refusal is shown. */}
      {tree.status === 'failed' && <Failure failure={tree.failure} again={tree.again} />}
      {tree.status === 'ready' &&
        (!space?.moving && room?.permissions?.includes('comment') ? (
          <Composer say={chat.say} />
        ) : (
          <p className={pwClass('pw-chat-note pw-muted')}>{tr('platform.ui.room.readOnly')}</p>
        ))}
    </>,
  )
}

function Excerpt({ uri, text, close }: { uri: string; text: string; close: () => void }) {
  const { client, space, versions, offline } = useSurface()
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<PlatformFailure | null>(null)
  const submit = async (doc: string) => {
    if (!space || offline || busy || failure?.code === 'response_lost') return
    setBusy(true)
    try {
      await client.run(doc, 'doc.patch_blocks', {
        mode: 'suggestion',
        linked_uri: uri,
        ops: [{ op: 'insert', where: 'end', markdown: text }],
      })
      versions.bump(space.space_id)
      close()
    } catch (error) {
      setFailure(failureOf(error))
    } finally {
      setBusy(false)
    }
  }
  if (!space) return null
  return (
    <RoomPicker
      spaceId={space.space_id}
      close={close}
      insert={(doc) => void submit(doc)}
      documentsOnly
      disabled={busy || offline || failure?.code === 'response_lost'}
    >
      {failure && <Failure failure={failure} />}
    </RoomPicker>
  )
}
