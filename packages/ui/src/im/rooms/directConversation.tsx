/*
 * A direct conversation: its history, composer and send feedback.
 *
 * Loading and sending belong to the host; this view owns only the polling
 * lifecycle, draft limits and the shape of what it shows.
 */
import {
  useEffect,
  useId,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
  type RefObject,
} from 'react'
import { roomClass } from './classes.js'
import { Button } from '../../primitives/index.js'
import {
  AttachmentPicker,
  NoticeBanner,
  PendingAttachments,
  createPendingAttachments,
  hasOversizeAttachments,
  type PendingAttachment,
} from '../../patterns/index.js'
import { ChatComposer } from '../../patterns/Chat.js'
import { composerDocumentToText, type ComposerDocument } from '../../patterns/composerDocument.js'
import { ArrowUp, Plus } from '../../icons/index.js'
import type { Translate } from '../../i18n.js'
import { dmKey, type PeerDeliveryErrorCode } from '../model.js'
import { ROOM_DM_MAX_BYTES, roomDmKey, type RoomDmScope } from './roomDm.js'
import { Timeline } from './timeline.js'
import type { AttachmentRef, HumanImMessage } from './types.js'

const POLL_MS = 5_000
const MAX_MESSAGE_BYTES = 8 * 1024
const MAX_MESSAGE_LENGTH = 8_000
const MAX_DM_ATTACHMENTS = 8
const DEFAULT_MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024
const encoder = new TextEncoder()

function useOwnedSignal(): RefObject<AbortController | null> {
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

function useConversationRead(
  load: (signal: AbortSignal) => Promise<HumanImMessage[]>,
  refresh: number,
  sending: boolean,
  errorOf: (failure: unknown) => string,
) {
  const [data, setData] = useState<HumanImMessage[]>()
  const [error, setError] = useState<string>()
  const [busy, setBusy] = useState(true)
  useEffect(() => {
    if (sending) return
    const controller = new AbortController()
    const { signal } = controller
    let timer: ReturnType<typeof setTimeout> | undefined
    let running = false
    function schedule() {
      if (document.visibilityState !== 'hidden') timer = setTimeout(() => void read(false), POLL_MS)
    }
    async function read(showBusy: boolean) {
      if (signal.aborted || running || document.visibilityState === 'hidden') return
      running = true
      if (showBusy) setBusy(true)
      try {
        const next = await load(signal)
        if (!signal.aborted) {
          setData(next)
          setError(undefined)
        }
      } catch (failure) {
        if (!signal.aborted) setError(errorOf(failure))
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
    document.addEventListener('visibilitychange', visibilityChanged, { signal })
    void read(true)
    return () => {
      controller.abort()
      clearTimeout(timer)
    }
  }, [errorOf, load, refresh, sending])
  return { data, setData, error, busy }
}

export function DirectConversation({
  nodeId,
  actor,
  authorName = actor,
  recipientName = authorName,
  privateScope,
  peerDisabled = false,
  onEnablePeer,
  peerHealthError,
  onOpenNodeSettings,
  maxAttachmentBytes = DEFAULT_MAX_ATTACHMENT_BYTES,
  uploadAttachment,
  renderAttachments,
  draft,
  setDraft,
  sending,
  sendError,
  send,
  t,
  locale,
  refresh,
  readVisible,
  onRead,
  onReceived,
  load,
  errorOf,
}: {
  nodeId: string
  actor: string
  authorName?: string
  /** Display name shown in the composer placeholder; defaults to authorName. */
  recipientName?: string
  privateScope?: RoomDmScope
  /** The paired peer is disabled: the history stays readable and sending is paused. */
  peerDisabled?: boolean
  /** Re-enables the paired peer; the workspace refreshes peers after it resolves. */
  onEnablePeer?: () => Promise<void> | void
  /** Most recent passive or probed delivery error for a paired direct peer. */
  peerHealthError?: PeerDeliveryErrorCode
  /** Opens node settings so the user can inspect pairing, connectivity, or relay status. */
  onOpenNodeSettings?: () => void
  /** Maximum bytes allowed per direct-message attachment. */
  maxAttachmentBytes?: number
  /** Uploads one file for a 1v1 direct message; omitted on hosts without DM attachment support. */
  uploadAttachment?: (props: {
    peerNodeId: string
    file: File
    signal: AbortSignal
  }) => Promise<{ attachmentId: string }>
  /** Renders downloadable attachment rows for one direct message. */
  renderAttachments?: (props: { messageId: string; attachments: AttachmentRef[] }) => ReactNode
  draft: ComposerDocument
  setDraft: (value: ComposerDocument) => void
  sending: boolean
  sendError: string | undefined
  send: (text: string, attachmentIds?: readonly string[]) => Promise<HumanImMessage | undefined>
  t: Translate
  locale: string
  refresh: number
  readVisible: boolean
  onRead: (id: string) => void
  onReceived: (messages: readonly HumanImMessage[], historyKey: string) => void
  load: (signal: AbortSignal) => Promise<HumanImMessage[]>
  errorOf: (failure: unknown) => string
}) {
  const scope = useOwnedSignal()
  const inputHint = useId()
  const [enabling, setEnabling] = useState(false)
  const [enableFailed, setEnableFailed] = useState(false)
  const [files, setFiles] = useState<PendingAttachment[]>([])
  const [uploading, setUploading] = useState(false)
  const [attachmentError, setAttachmentError] = useState(false)
  const prepared = useRef(new Map<File, string>())
  const historyKey = privateScope ? roomDmKey(privateScope) : dmKey(nodeId, actor)
  const draftText = composerDocumentToText(draft)
  const tooLong = privateScope
    ? encoder.encode(draftText).length > ROOM_DM_MAX_BYTES
    : draftText.length > MAX_MESSAGE_LENGTH || encoder.encode(draftText).length > MAX_MESSAGE_BYTES
  const mayAttach =
    !privateScope && !peerDisabled && Boolean(uploadAttachment && maxAttachmentBytes > 0)
  const oversize = hasOversizeAttachments(files, maxAttachmentBytes)
  const busy = sending || uploading
  const { data, setData, error, busy: loading } = useConversationRead(load, refresh, busy, errorOf)
  useEffect(() => {
    if (data) onReceived(data, historyKey)
  }, [data, onReceived, historyKey])

  const addFiles = (added: readonly PendingAttachment[]) => {
    if (!added.length) return
    setAttachmentError(false)
    setFiles((current) => [...current, ...added].slice(0, MAX_DM_ATTACHMENTS))
  }
  const addRawFiles = (raw: readonly File[]) => {
    if (!mayAttach || raw.length === 0) return
    addFiles(createPendingAttachments(raw))
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const signal = scope.current?.signal
    if (
      !signal ||
      busy ||
      peerDisabled ||
      tooLong ||
      oversize ||
      (!draftText.trim() && !files.length)
    )
      return
    const attachmentIds: string[] = []
    if (!privateScope && files.length > 0 && uploadAttachment) {
      setUploading(true)
      setAttachmentError(false)
      try {
        for (const { file } of files) {
          let id = prepared.current.get(file)
          if (!id) {
            id = (await uploadAttachment({ peerNodeId: nodeId, file, signal })).attachmentId
            prepared.current.set(file, id)
          }
          attachmentIds.push(id)
        }
      } catch {
        if (!signal.aborted) setAttachmentError(true)
        return
      } finally {
        if (!signal.aborted) setUploading(false)
      }
    }
    const sent = await send(draftText, attachmentIds.length ? attachmentIds : undefined)
    if (sent && !signal.aborted) {
      setFiles([])
      prepared.current.clear()
      setAttachmentError(false)
      setData((rows) => [
        ...(rows ?? []).filter((row) => row.direction !== sent.direction || row.id !== sent.id),
        sent,
      ])
    }
  }
  async function enablePeer() {
    if (!onEnablePeer || enabling) return
    setEnabling(true)
    setEnableFailed(false)
    try {
      await onEnablePeer()
    } catch {
      if (scope.current) setEnableFailed(true)
    } finally {
      if (scope.current) setEnabling(false)
    }
  }

  const isDenied = (code: string | undefined) => code === 'dm_not_allowed' || code === 'forbidden'
  if (privateScope && (isDenied(error) || isDenied(sendError))) {
    return (
      <p className={roomClass('cwim-error')} role="alert">
        {t('rooms.dm.notAllowed')}
      </p>
    )
  }
  const roomDmError = (code: string) => {
    if (code === 'operation_pending') return t('rooms.dm.busy')
    if (code === 'upstream_unreachable' || code === 'unavailable') return t('rooms.dm.unreachable')
    return t('chat.sendFailed', { reason: t(`error.${code}`) })
  }
  const deliveryBlockedReason =
    !privateScope &&
    !peerDisabled &&
    peerHealthError &&
    (data ?? []).some(
      (row) => row.direction === 'outbound' && (row.status === 'queued' || row.status === 'failed'),
    )
      ? peerHealthError
      : undefined

  return (
    <>
      {error && (
        <p className={roomClass('cwim-error')} role="alert">
          {privateScope
            ? t('rooms.dm.loadFailed')
            : t('chat.refreshFailed', { reason: t(`error.${error}`) })}
        </p>
      )}
      <Timeline
        messages={data ?? []}
        busy={loading}
        failed={Boolean(error)}
        renderAttachments={privateScope ? undefined : renderAttachments}
        {...{ actor: authorName, t, locale, readVisible, onRead }}
      />
      {peerDisabled && (
        <NoticeBanner
          as="aside"
          tone="warning"
          title={t('conversations.peerDisabled.title')}
          aria-label={t('conversations.peerDisabled.title')}
          actions={
            onEnablePeer ? (
              <Button type="button" size="sm" disabled={enabling} onClick={() => void enablePeer()}>
                {t(
                  enabling
                    ? 'conversations.peerDisabled.enabling'
                    : 'conversations.peerDisabled.enable',
                )}
              </Button>
            ) : undefined
          }
        >
          <p>{t('conversations.peerDisabled.notice')}</p>
          {enableFailed && (
            <p className={roomClass('cwim-error')} role="alert">
              {t('conversations.peerDisabled.failed')}
            </p>
          )}
        </NoticeBanner>
      )}
      {deliveryBlockedReason && (
        <NoticeBanner
          as="aside"
          tone="warning"
          title={t('conversations.deliveryBlocked.title')}
          aria-label={t('conversations.deliveryBlocked.title')}
          actions={
            onOpenNodeSettings ? (
              <Button type="button" size="sm" onClick={onOpenNodeSettings}>
                {t('conversations.deliveryBlocked.action')}
              </Button>
            ) : undefined
          }
        >
          <p>{t(`conversations.deliveryBlocked.${deliveryBlockedReason}`)}</p>
        </NoticeBanner>
      )}
      <ChatComposer
        className={roomClass('cwr-chat-compose cwim-dm-compose')}
        surfaceClassName={roomClass('cwim-composer-surface cwr-chat-entry')}
        actionsClassName={roomClass('cwim-composer-actions cwr-row cwr-chat-tools')}
        onSubmit={(event) => void submit(event)}
        header={
          files.length > 0 ? (
            <PendingAttachments
              entries={files}
              onRemove={(entry) => {
                setFiles((current) => current.filter((candidate) => candidate.key !== entry.key))
                prepared.current.delete(entry.file)
                setAttachmentError(false)
              }}
              removeLabel={(file) => t('rooms.chat.removeAttachment', { file: file.name })}
              disabled={busy}
              maxBytes={maxAttachmentBytes}
              sizeError={t('rooms.err.attachmentSize')}
            />
          ) : undefined
        }
        drop={
          mayAttach
            ? {
                disabled: busy,
                label: t('rooms.chat.dropToAttach'),
                onDropFiles: addRawFiles,
              }
            : undefined
        }
        editor={{
          value: draft,
          maxLength: MAX_MESSAGE_LENGTH + 1,
          readOnly: busy || peerDisabled,
          onPasteFiles: mayAttach ? addRawFiles : undefined,
          submitShortcut: 'enter',
          'aria-label': t('chat.message'),
          placeholder: t('chat.composerPlaceholder', { name: recipientName }),
          'aria-invalid': tooLong || sendError === 'invalid_message',
          'aria-describedby': privateScope ? inputHint : undefined,
          onChange: setDraft,
        }}
        tools={
          mayAttach ? (
            <AttachmentPicker
              label={
                <>
                  <Plus />
                  <span className={roomClass('cwim-visually-hidden')}>
                    {t('rooms.chat.attach')}
                  </span>
                </>
              }
              count={files.length}
              disabled={busy || files.length >= MAX_DM_ATTACHMENTS}
              onAdd={addFiles}
            />
          ) : undefined
        }
        send={{
          className: roomClass('cwr-chat-send'),
          disabled:
            busy || peerDisabled || tooLong || oversize || (!draftText.trim() && !files.length),
          children: !busy ? (
            <>
              <ArrowUp />
              <span className={roomClass('cwim-visually-hidden')}>{t('chat.send')}</span>
            </>
          ) : (
            t('chat.sending')
          ),
        }}
      >
        {tooLong && (
          <p className={roomClass('cwim-error')} role="alert">
            {t(privateScope ? 'rooms.dm.tooLong' : 'chat.tooLong')}
          </p>
        )}
        {attachmentError && (
          <p className={roomClass('cwim-error')} role="alert">
            {t('rooms.err.attach')}
          </p>
        )}
        {sendError && (
          <p className={roomClass('cwim-error')} role="alert">
            {privateScope
              ? roomDmError(sendError)
              : sendError === 'unavailable'
                ? t('chat.sendUnconfirmed')
                : t('chat.sendFailed', { reason: t(`error.${sendError}`) })}
          </p>
        )}
        {privateScope && (
          <p id={inputHint} className={roomClass('cwim-muted cwim-composer-hint')}>
            {t('rooms.dm.help')}
          </p>
        )}
      </ChatComposer>
    </>
  )
}
