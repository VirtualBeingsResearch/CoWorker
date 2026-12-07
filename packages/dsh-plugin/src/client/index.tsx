import { useCallback, useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react'
import en from '../../locale/en.json' with { type: 'json' }
import zh from '../../locale/zh.json' with { type: 'json' }
import {
  createImApi,
  errorCode,
  type ConnectionRpc,
  type ErrorCode,
  type HumanImIdentity,
  type HumanImMessage,
  type HumanImPeer,
  type ImApi,
} from './api.js'
import { styles } from './styles.js'
import { RoomsPanel, roomEn, roomZh } from './rooms/index.js'
import type { VoiceApi } from './voice/index.js'
import { ConnectedVoiceRoom } from './voiceNetwork.js'
import { WorkbenchPanel, createWorkbenchApi } from './workbench/index.js'
import { RelayPanel } from './relay.js'
import { PeerRoutes } from './peerRoutes.js'
import { IdentityBackupPanel } from './identityBackup.js'
import { extensionLocale } from './extensionLocale.js'
import { RoomAttachments, uploadRoomAttachment } from './attachments.js'

const NS = 'coworker.im'
const PANEL = 'coworker-im'
const POLL_MS = 5_000
const IM_TABS = ['direct', 'rooms', 'pairing'] as const
const voiceApiFor = (api: ImApi): VoiceApi => ({
  setVoicePresence: (roomId, hostNodeId, input, signal) =>
    api.invoke('setVoicePresence', { roomId, hostNodeId, input }, signal),
  sendVoiceSignal: (roomId, hostNodeId, input, signal) =>
    api.invoke('sendVoiceSignal', { roomId, hostNodeId, input }, signal),
  pollRoomVoice: (roomId, hostNodeId, cursor, signal) =>
    api.invoke('pollRoomVoice', { roomId, hostNodeId, cursor }, signal),
})
const MAX_PAIRING_BYTES = 16 * 1024
const MAX_MESSAGE_BYTES = 8 * 1024
const MAX_MESSAGE_LENGTH = 8_000
const encoder = new TextEncoder()

export type Translate = (key: string, args?: Record<string, string | number>) => string
type PageProps = { t: Translate }
type IconProps = { size: number; active: boolean }

interface ClientContext {
  connection: { rpc: ConnectionRpc }
  locale: {
    register(
      namespace: string,
      dictionaries: { en: Record<string, string>; zh: Record<string, string> },
    ): () => void
    bind(namespace: string): Translate
    getLocale(): { active: string }
  }
  slots: {
    inject(name: string, register: () => () => void): () => void
    register(
      options: { name: 'main'; key: string; locale: string },
      component: (props: PageProps) => React.JSX.Element,
    ): () => void
    register(
      options: { name: 'sidebar.panellist'; id: string; order: number; label: () => string },
      component: (props: IconProps) => React.JSX.Element,
    ): () => void
  }
  effect(register: () => () => void, label: string): void
}

export const inject = ['slots', 'connection', 'locale']

export function apply(ctx: ClientContext): void {
  const api = createImApi(ctx.connection.rpc)
  const workbenchApi = createWorkbenchApi(api.invoke)
  ctx.effect(
    () =>
      ctx.locale.register(NS, {
        en: { ...en.ui, ...extensionLocale(0), ...roomEn },
        zh: { ...zh.ui, ...extensionLocale(1), ...roomZh },
      }),
    'coworker-im: locale',
  )
  const t = ctx.locale.bind(NS)
  function Main({ t: translate }: PageProps) {
    return <ImPage api={api} t={translate} locale={ctx.locale.getLocale().active} />
  }
  function WorkbenchPage({ t: translate }: PageProps) {
    return (
      <main className="cwim">
        <style>{styles}</style>
        <div className="cwim-page">
          <WorkbenchPanel api={workbenchApi} t={translate} />
        </div>
      </main>
    )
  }
  ctx.slots.inject('main', () => {
    const main = ctx.slots.register({ name: 'main', key: PANEL, locale: NS }, Main)
    const workbench = ctx.slots.register(
      { name: 'main', key: `${PANEL}-workbench`, locale: NS },
      WorkbenchPage,
    )
    return () => {
      workbench()
      main()
    }
  })
  ctx.slots.inject('sidebar.panellist', () => {
    const main = ctx.slots.register(
      { name: 'sidebar.panellist', id: PANEL, order: 40, label: () => t('title') },
      PanelIcon,
    )
    const workbench = ctx.slots.register(
      {
        name: 'sidebar.panellist',
        id: `${PANEL}-workbench`,
        order: 41,
        label: () => t('nav.workbench'),
      },
      WorkbenchIcon,
    )
    return () => {
      workbench()
      main()
    }
  })
}

function PanelIcon({ size, active }: IconProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path
        fill={active ? 'currentColor' : 'none'}
        fillOpacity=".15"
        d="M15 14H9l-4 3v-3a3 3 0 0 1-2-3V6a3 3 0 0 1 3-3h9a3 3 0 0 1 3 3v5a3 3 0 0 1-3 3Z"
      />
      <path d="M13 18h4l4 3v-4a3 3 0 0 0 1-2v-4a3 3 0 0 0-1-2M7 8.5h7" />
    </svg>
  )
}

function WorkbenchIcon({ size, active }: IconProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <rect
        x="3"
        y="7"
        width="18"
        height="13"
        rx="2"
        fill={active ? 'currentColor' : 'none'}
        fillOpacity=".15"
      />
      <path d="M8 7V5a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2M3 12h18m-9 0v3" />
    </svg>
  )
}

function useOwnedSignal() {
  const scope = useRef<AbortController | null>(null)
  useEffect(() => {
    const controller = new AbortController()
    scope.current = controller
    return () => {
      scope.current = null
      controller.abort()
    }
  }, [])
  return scope
}

function useRead<T>(
  load: (signal: AbortSignal) => Promise<T>,
  refresh: number,
  options: { poll?: boolean; paused?: boolean } = {},
) {
  const { poll = false, paused = false } = options
  const [data, setData] = useState<T>()
  const [error, setError] = useState<ErrorCode>()
  const [busy, setBusy] = useState(!paused)
  useEffect(() => {
    if (paused) return
    const controller = new AbortController()
    const { signal } = controller
    let timer: ReturnType<typeof setTimeout> | undefined
    let running = false
    function schedule() {
      if (poll && document.visibilityState !== 'hidden')
        timer = setTimeout(() => void read(false), POLL_MS)
    }
    async function read(showBusy: boolean) {
      if (signal.aborted || running) return
      running = true
      if (showBusy) setBusy(true)
      try {
        const next = await load(signal)
        if (!signal.aborted) {
          setData(next)
          setError(undefined)
        }
      } catch (failure) {
        if (!signal.aborted) setError(errorCode(failure))
      } finally {
        running = false
        if (!signal.aborted) {
          setBusy(false)
          schedule()
        }
      }
    }
    function visibilityChanged() {
      clearTimeout(timer)
      if (document.visibilityState !== 'hidden') void read(false)
    }
    if (poll) document.addEventListener('visibilitychange', visibilityChanged, { signal })
    void read(true)
    return () => {
      controller.abort()
      clearTimeout(timer)
    }
  }, [load, refresh, poll, paused])
  return { data, setData, error, busy }
}

function ImPage({ api, t, locale }: { api: ImApi; t: Translate; locale: string }) {
  const title = useId()
  const chatTitle = useId()
  const [refresh, setRefresh] = useState(0)
  const [selection, setSelection] = useState({ nodeId: '', actor: '' })
  const [drafts, setDrafts] = useState(() => new Map<string, string>())
  const [sendStates, setSendStates] = useState(
    () => new Map<string, { sending: boolean; error?: ErrorCode }>(),
  )
  const sendingConversations = useRef(new Set<string>())
  const scope = useOwnedSignal()
  const { data, setData, error, busy } = useRead(api.snapshot, refresh)
  const [tab, setTab] = useState<(typeof IM_TABS)[number]>()
  const activeTab = tab ?? (data?.peers.length ? 'direct' : 'pairing')
  const voiceApi = useMemo(() => voiceApiFor(api), [api])
  const selectedPeer =
    data?.peers.find((peer) => peer.nodeId === selection.nodeId) ?? data?.peers[0]
  const selectedActor =
    selectedPeer?.actors.find((actor) => actor === selection.actor) ?? selectedPeer?.actors[0]
  const conversationKey = JSON.stringify([selectedPeer?.nodeId, selectedActor])
  const onRefresh = () => setRefresh((version) => version + 1)
  function updateDraft(value: string) {
    setDrafts((previous) => {
      const next = new Map(previous)
      if (value) next.set(conversationKey, value)
      else next.delete(conversationKey)
      return next
    })
    setSendStates((previous) => {
      const state = previous.get(conversationKey)
      if (!state?.error || state.error === 'unavailable') return previous
      const next = new Map(previous)
      next.delete(conversationKey)
      return next
    })
  }

  async function send(text: string): Promise<HumanImMessage | undefined> {
    const signal = scope.current?.signal
    if (
      !signal ||
      !selectedPeer ||
      !selectedActor ||
      sendingConversations.current.has(conversationKey)
    )
      return

    const recipient = { peerNodeId: selectedPeer.nodeId, actorId: selectedActor }
    sendingConversations.current.add(conversationKey)
    setSendStates((previous) => new Map(previous).set(conversationKey, { sending: true }))
    try {
      const sent = await api.send(recipient, text, signal)
      if (signal.aborted) return
      updateDraft('')
      setSendStates((previous) => {
        const next = new Map(previous)
        next.delete(conversationKey)
        return next
      })
      return sent
    } catch (failure) {
      if (!signal.aborted) {
        setSendStates((previous) =>
          new Map(previous).set(conversationKey, { sending: false, error: errorCode(failure) }),
        )
      }
    } finally {
      sendingConversations.current.delete(conversationKey)
    }
  }
  const sendState = sendStates.get(conversationKey)

  return (
    <section className="cwim" aria-labelledby={title}>
      <style>{styles}</style>
      <div className="cwim-page">
        <header className="cwim-topbar">
          <h1 id={title}>{t('title')}</h1>
          <button type="button" className="cwim-button" disabled={busy} onClick={onRefresh}>
            {t(busy && data ? 'refreshing' : 'refresh')}
          </button>
        </header>
        <nav aria-label={t('title')} className="cwim-nav">
          {IM_TABS.map((item) => (
            <button
              key={item}
              className="cwim-button"
              type="button"
              aria-pressed={activeTab === item}
              onClick={() => setTab(item)}
            >
              {t(`nav.${item}`)}
            </button>
          ))}
        </nav>
        {error && (
          <p className="cwim-error" role="alert">
            {t('refreshFailed', { reason: t(`error.${error}`) })}
          </p>
        )}
        {!data && !error && (
          <p className="cwim-muted" role="status">
            {t('loading')}
          </p>
        )}
        {error && !data && activeTab === 'pairing' && (
          <IdentityBackupPanel api={api} t={t} restore onRestored={onRefresh} />
        )}
        {data && (
          <>
            {activeTab === 'pairing' && (
              <>
                <Pairing
                  local={data.local}
                  api={api}
                  t={t}
                  initiallyOpen={!data.peers.length}
                  onPaired={(peer) => {
                    setData(
                      (current) =>
                        current && {
                          ...current,
                          peers: [
                            ...current.peers.filter((entry) => entry.nodeId !== peer.nodeId),
                            peer,
                          ],
                        },
                    )
                    setSelection({ nodeId: peer.nodeId, actor: '' })
                    onRefresh()
                  }}
                />
                <RelayPanel api={api} peers={data.peers} t={t} />
                <PeerRoutes api={api} local={data.local} peers={data.peers} t={t} />
                <IdentityBackupPanel api={api} t={t} restore={false} onRestored={onRefresh} />
              </>
            )}
            {activeTab === 'rooms' && (
              <RoomsPanel
                call={api.invoke}
                t={t}
                peers={data.peers}
                localActor={data.local}
                locale={locale}
                renderVoice={(props) => (
                  <ConnectedVoiceRoom {...props} api={voiceApi} connection={api} t={t} />
                )}
                renderAttachments={(props) => <RoomAttachments {...props} t={t} />}
                uploadAttachment={uploadRoomAttachment}
              />
            )}
            {activeTab === 'direct' && (
              <section className="cwim-card cwim-chat" aria-labelledby={chatTitle}>
                <h2 id={chatTitle}>{t('chat.title')}</h2>
                {!selectedPeer ? (
                  <p className="cwim-muted">{t('chat.noPeers')}</p>
                ) : (
                  <>
                    <div className="cwim-grid">
                      <label className="cwim-field">
                        {t('chat.peer')}
                        <select
                          value={selectedPeer.nodeId}
                          onChange={(event) =>
                            setSelection({ nodeId: event.target.value, actor: '' })
                          }
                        >
                          {data.peers.map((peer) => (
                            <option key={peer.nodeId} value={peer.nodeId}>
                              {peer.name ? `${peer.name} (${peer.nodeId})` : peer.nodeId}
                            </option>
                          ))}
                        </select>
                      </label>
                      <label className="cwim-field">
                        {t('chat.actor')}
                        <select
                          value={selectedActor ?? ''}
                          disabled={!selectedActor}
                          onChange={(event) =>
                            setSelection({ nodeId: selectedPeer.nodeId, actor: event.target.value })
                          }
                        >
                          {!selectedActor && <option value="">{t('chat.noActors')}</option>}
                          {selectedPeer.actors.map((actor) => (
                            <option key={actor} value={actor}>
                              {actor}
                            </option>
                          ))}
                        </select>
                      </label>
                    </div>
                    {selectedActor && (
                      <Conversation
                        key={conversationKey}
                        api={api}
                        nodeId={selectedPeer.nodeId}
                        actor={selectedActor}
                        draft={drafts.get(conversationKey) ?? ''}
                        setDraft={updateDraft}
                        sending={sendState?.sending ?? false}
                        sendError={sendState?.error}
                        send={send}
                        refresh={refresh}
                        t={t}
                        locale={locale}
                      />
                    )}
                  </>
                )}
              </section>
            )}
          </>
        )}
      </div>
    </section>
  )
}

function Pairing({
  local,
  api,
  t,
  initiallyOpen,
  onPaired,
}: {
  local: HumanImIdentity
  api: ImApi
  t: Translate
  initiallyOpen: boolean
  onPaired: (peer: HumanImPeer) => void
}) {
  const bodyId = useId()
  const title = useId()
  const inputHint = useId()
  const [open, setOpen] = useState(initiallyOpen)
  const [showCode, setShowCode] = useState(false)
  const [code, setCode] = useState('')
  const [copyStatus, setCopyStatus] = useState<'copied' | 'copyFailed'>()
  const [pairError, setPairError] = useState<ErrorCode>()
  const [imported, setImported] = useState(false)
  const [busy, setBusy] = useState(false)
  const scope = useOwnedSignal()
  const copying = useRef(false)
  const pending = useRef(false)
  const tooLong = encoder.encode(code).length > MAX_PAIRING_BYTES

  async function copy() {
    const signal = scope.current?.signal
    if (!signal || copying.current) return
    copying.current = true
    try {
      await navigator.clipboard.writeText(local.pairingCode)
      if (!signal.aborted) setCopyStatus('copied')
    } catch {
      if (!signal.aborted) {
        setShowCode(true)
        setCopyStatus('copyFailed')
      }
    } finally {
      copying.current = false
    }
  }

  async function pair(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const signal = scope.current?.signal
    if (!signal || pending.current || tooLong || !code.trim()) return
    pending.current = true
    setBusy(true)
    setPairError(undefined)
    setImported(false)
    try {
      const paired = await api.pair(code.trim(), signal)
      if (!signal.aborted) {
        setCode('')
        setImported(true)
        onPaired(paired)
      }
    } catch (failure) {
      if (!signal.aborted) setPairError(errorCode(failure))
    } finally {
      pending.current = false
      if (!signal.aborted) setBusy(false)
    }
  }

  return (
    <section className="cwim-card" aria-labelledby={title}>
      <h2 id={title}>
        {initiallyOpen ? (
          <span className="cwim-onboarding-title">{t('pairing.title')}</span>
        ) : (
          <button
            type="button"
            className="cwim-disclosure"
            aria-expanded={open}
            aria-controls={bodyId}
            onClick={() => setOpen((value) => !value)}
          >
            {t('pairing.title')}
            <Chevron />
          </button>
        )}
      </h2>
      <div id={bodyId} hidden={!initiallyOpen && !open} className="cwim-pairing">
        <p className="cwim-muted">{t('pairing.description')}</p>
        <h3>{t('pairing.thisNode')}</h3>
        <dl className="cwim-identity">
          <div>
            <dt>{t('pairing.nodeId')}</dt>
            <dd>
              <bdi>{local.nodeId}</bdi>
            </dd>
          </div>
          <div>
            <dt>{t('pairing.actorId')}</dt>
            <dd>
              <bdi>{local.actorId}</bdi>
            </dd>
          </div>
          <div>
            <dt>{t('pairing.endpoint')}</dt>
            <dd>
              <bdi>{local.endpoint}</bdi>
            </dd>
          </div>
        </dl>
        <ol className="cwim-steps">
          <li>
            <h3>{t('pairing.exportTitle')}</h3>
            <p className="cwim-muted">{t('pairing.exportHelp')}</p>
            <button type="button" className="cwim-button" onClick={() => void copy()}>
              {t('pairing.copy')}
            </button>
            <p className={copyStatus === 'copyFailed' ? 'cwim-error' : 'cwim-muted'} role="status">
              {copyStatus && t(`pairing.${copyStatus}`)}
            </p>
            <details open={showCode} onToggle={(event) => setShowCode(event.currentTarget.open)}>
              <summary>{t('pairing.showCode')}</summary>
              <label className="cwim-field">
                {t('pairing.localCode')}
                <textarea
                  readOnly
                  dir="ltr"
                  value={local.pairingCode}
                  rows={3}
                  onFocus={(event) => event.currentTarget.select()}
                />
              </label>
            </details>
          </li>
          <li>
            <h3>{t('pairing.importTitle')}</h3>
            <form onSubmit={(event) => void pair(event)}>
              <p id={inputHint} className="cwim-muted">
                {t('pairing.importHelp')}
              </p>
              <label className="cwim-field">
                {t('pairing.remoteCode')}
                <textarea
                  value={code}
                  rows={3}
                  dir="ltr"
                  maxLength={MAX_PAIRING_BYTES + 1}
                  spellCheck={false}
                  autoCapitalize="off"
                  autoComplete="off"
                  readOnly={busy}
                  aria-invalid={tooLong || pairError === 'invalid_pairing'}
                  aria-describedby={inputHint}
                  onChange={(event) => {
                    setCode(event.target.value)
                    setPairError(undefined)
                    setImported(false)
                  }}
                />
              </label>
              <button
                type="submit"
                className="cwim-button cwim-primary"
                disabled={busy || !code.trim() || tooLong}
              >
                {t(busy ? 'pairing.importing' : 'pairing.import')}
              </button>
              {tooLong && (
                <p className="cwim-error" role="alert">
                  {t('pairing.tooLong')}
                </p>
              )}
              {pairError && (
                <p className="cwim-error" role="alert">
                  {t(`error.${pairError}`)}
                </p>
              )}
              <p className="cwim-muted" role="status">
                {imported && t('pairing.imported')}
              </p>
            </form>
          </li>
        </ol>
      </div>
    </section>
  )
}

function Chevron() {
  return (
    <svg
      height="16"
      width="16"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      aria-hidden="true"
    >
      <path d="m4 6 4 4 4-4" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

function Conversation({
  api,
  nodeId,
  actor,
  draft,
  setDraft,
  sending,
  sendError,
  send,
  t,
  locale,
  refresh,
}: {
  api: ImApi
  nodeId: string
  actor: string
  draft: string
  setDraft: (value: string) => void
  sending: boolean
  sendError: ErrorCode | undefined
  send: (text: string) => Promise<HumanImMessage | undefined>
  t: Translate
  locale: string
  refresh: number
}) {
  const scope = useOwnedSignal()
  const inputHint = useId()
  const tooLong =
    draft.length > MAX_MESSAGE_LENGTH || encoder.encode(draft).length > MAX_MESSAGE_BYTES
  const load = useCallback(
    (signal: AbortSignal) => api.messages({ peerNodeId: nodeId, actorId: actor }, signal),
    [api, nodeId, actor],
  )
  const { data, setData, error, busy } = useRead(load, refresh, { poll: true, paused: sending })

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const signal = scope.current?.signal
    if (!signal || sending || tooLong || !draft.trim()) return
    const sent = await send(draft)
    if (sent && !signal.aborted) {
      setData((rows) => [
        ...(rows ?? []).filter((row) => row.direction !== sent.direction || row.id !== sent.id),
        sent,
      ])
    }
  }

  return (
    <>
      {error && (
        <p className="cwim-error" role="alert">
          {t('chat.refreshFailed', { reason: t(`error.${error}`) })}
        </p>
      )}
      <Timeline
        messages={data ?? []}
        busy={busy}
        failed={Boolean(error)}
        actor={actor}
        t={t}
        locale={locale}
      />
      <form className="cwim-compose" onSubmit={(event) => void submit(event)}>
        <label className="cwim-field">
          {t('chat.message')}
          <textarea
            dir="auto"
            value={draft}
            rows={3}
            maxLength={MAX_MESSAGE_LENGTH + 1}
            readOnly={sending}
            aria-invalid={tooLong || sendError === 'invalid_message'}
            aria-describedby={inputHint}
            onChange={(event) => setDraft(event.target.value)}
          />
        </label>
        {tooLong && (
          <p className="cwim-error" role="alert">
            {t('chat.tooLong')}
          </p>
        )}
        {sendError && (
          <p className="cwim-error" role="alert">
            {sendError === 'unavailable'
              ? t('chat.sendUnconfirmed')
              : t('chat.sendFailed', { reason: t(`error.${sendError}`) })}
          </p>
        )}
        <div className="cwim-compose-footer">
          <p id={inputHint} className="cwim-muted">
            {t('chat.deliveryHelp')}
          </p>
          <button
            type="submit"
            className="cwim-button cwim-primary"
            disabled={sending || !draft.trim() || tooLong}
          >
            {t(sending ? 'chat.sending' : 'chat.send')}
          </button>
        </div>
      </form>
    </>
  )
}

function Timeline({
  messages,
  busy,
  failed,
  actor,
  t,
  locale,
}: {
  messages: HumanImMessage[]
  busy: boolean
  failed: boolean
  actor: string
  t: Translate
  locale: string
}) {
  const title = useId()
  const viewport = useRef<HTMLDivElement>(null)
  const follow = useRef(true)
  const timestamp = useMemo(() => {
    const options: Intl.DateTimeFormatOptions = { dateStyle: 'medium', timeStyle: 'short' }
    try {
      return new Intl.DateTimeFormat(locale, options)
    } catch {
      return new Intl.DateTimeFormat(undefined, options)
    }
  }, [locale])
  useEffect(() => {
    const node = viewport.current
    if (node && follow.current) node.scrollTop = node.scrollHeight
  }, [messages])

  return (
    <div className="cwim-timeline">
      <h3 id={title}>{t('chat.recent')}</h3>
      <div
        ref={viewport}
        role="log"
        aria-labelledby={title}
        aria-relevant="additions text"
        tabIndex={0}
        className="cwim-message-log"
        onScroll={(event) => {
          const { scrollHeight, scrollTop, clientHeight } = event.currentTarget
          follow.current = scrollHeight - scrollTop - clientHeight < 48
        }}
      >
        {messages.length ? (
          <ol>
            {messages.map((row) => (
              <li
                key={`${row.direction}:${row.id}`}
                className={`cwim-message cwim-${row.direction}`}
              >
                <div className="cwim-message-byline">
                  <strong>
                    <bdi>{row.direction === 'outbound' ? t('chat.fromYou') : actor}</bdi>
                  </strong>
                  <time dateTime={row.timestamp}>
                    {timestamp.format(Date.parse(row.timestamp))}
                  </time>
                </div>
                <p dir="auto" className="cwim-bubble">
                  {row.text}
                </p>
                <span className={`cwim-message-status cwim-status-${row.status}`}>
                  {t(`status.${row.status}`)}
                </span>
              </li>
            ))}
          </ol>
        ) : (
          !failed && <p className="cwim-muted">{t(busy ? 'chat.loading' : 'chat.empty')}</p>
        )}
      </div>
    </div>
  )
}
