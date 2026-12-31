import { Drawer } from '@coworker/ui/patterns'
import { Button, Select } from '@coworker/ui/primitives'
import type { WebFormatService } from '@coworker/web-contracts'
import { Lock } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import type { ImApiClient } from './api.js'
import type { AttentionMode, ImRoom } from './model.js'
import styles from './im.module.css'

export const IM_PLUGIN_ID = 'builtin:im'
export const MEGABYTE = 1024 * 1024

export type TranslateFn = (key: string, values?: Record<string, string | number>) => string

export type AsyncLoadResult<T> = {
  data: T | null
  error: string
  loading: boolean
  reload: () => Promise<void>
}

export function useAsyncLoad<T>(
  loader: (signal: AbortSignal) => Promise<T>,
  deps: readonly unknown[],
): AsyncLoadResult<T> {
  const [data, setData] = useState<T | null>(null)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)
  const mountedRef = useRef(true)
  const loaderRef = useRef(loader)
  loaderRef.current = loader
  const controllerRef = useRef<AbortController | null>(null)

  const reload = useCallback(async () => {
    controllerRef.current?.abort()
    const controller = new AbortController()
    controllerRef.current = controller
    setLoading(true)
    try {
      const value = await loaderRef.current(controller.signal)
      if (!mountedRef.current || controller.signal.aborted) return
      setData(value)
      setError('')
    } catch (cause) {
      if (!mountedRef.current || controller.signal.aborted) return
      if (cause instanceof DOMException && cause.name === 'AbortError') return
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      if (mountedRef.current && !controller.signal.aborted) {
        setLoading(false)
      }
    }
  }, [])

  useEffect(() => {
    mountedRef.current = true
    void reload()
    return () => {
      mountedRef.current = false
      controllerRef.current?.abort()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- caller passes explicit reload deps
  }, deps)

  return { data, error, loading, reload }
}

export const asRecord = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' ? (value as Record<string, unknown>) : {}
export const text = (value: unknown, fallback = '') =>
  typeof value === 'string' ? value : fallback
export const num = (value: unknown) => (Number.isFinite(Number(value)) ? Number(value) : 0)
export const bytesLabel = (bytes: number) => `${(bytes / MEGABYTE).toFixed(2)} MB`
export const megabytes = (bytes: number) => Math.round((bytes / MEGABYTE) * 10) / 10
export const megabytesLabel = (bytes: number) => `${megabytes(bytes)} MB`
export const quotaPercent = (used: number, quota: number) =>
  quota > 0 ? Math.min(100, Math.round((used / quota) * 1000) / 10) : 0
export const roomName = (room: ImRoom) => text(room.name, text(room.room_name, room.room_id))
export const roomMembers = (room: ImRoom) =>
  num(room.member_count ?? (Array.isArray(room.members) ? room.members.length : 0))
export const roomSeq = (room: ImRoom) => num(room.latest_seq ?? room.seq ?? room.last_seq)
export const roomUsedBytes = (room: ImRoom) => num(room.attachment_bytes ?? room.storage_bytes)
export const roomQuotaBytes = (room: ImRoom) => {
  const quota = room.quota_bytes ?? room.storage_limit_bytes
  return quota == null ? null : num(quota)
}
export const isLocalMember = (room: ImRoom) => room.is_local_member === true
export const roomIsRetiring = (room: ImRoom) => Boolean(room.eviction_at) && room.archived !== true
export const shortFingerprint = (publicKey: string) =>
  (publicKey.match(/.{1,4}/g) ?? []).slice(0, 5).join(' ')

export function roomKindLabel(room: ImRoom, t: TranslateFn): string {
  const kind = text(room.kind, text(room.room_type))
  return t(kind === 'group' ? '群聊' : kind === 'dm' ? '私聊' : '外部托管')
}

export function attentionModeLabel(mode: AttentionMode, t: TranslateFn): string {
  return t(
    mode === 'immediate'
      ? '立即'
      : mode === 'digest'
        ? '摘要'
        : mode === 'badge'
          ? '徽章'
          : '提及或徽章',
  )
}

export function LoadState({
  error,
  t,
  onRetry,
}: {
  readonly error?: string
  readonly t: TranslateFn
  readonly onRetry?: () => void
}) {
  if (error) {
    return (
      <div className={styles.errorBox} role="alert">
        <span>{error}</span>
        {onRetry && (
          <Button size="sm" variant="outline" onClick={onRetry}>
            {t('重试')}
          </Button>
        )}
      </div>
    )
  }
  return <div className={styles.loadingBox}>{t('加载中…')}</div>
}

export function EmptyBox({ label }: { readonly label: string }) {
  return <div className={styles.emptyBox}>{label}</div>
}

export function SwitchCard({
  label,
  note,
  checked,
  disabled,
  onChange,
}: {
  readonly label: string
  readonly note: string
  readonly checked: boolean
  readonly disabled?: boolean
  readonly onChange: (value: boolean) => void
}) {
  return (
    <label className={styles.switchCard}>
      <span className={styles.switchCardText}>
        <b className={styles.switchCardTitle}>{label}</b>
        <small className={styles.switchCardNote}>{note}</small>
      </span>
      <input
        className={styles.switchControl}
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={(event) => onChange(event.target.checked)}
      />
    </label>
  )
}

export function KpiCard({
  label,
  note,
  value,
}: {
  readonly label: string
  readonly note: string
  readonly value: string | number
}) {
  return (
    <article className={styles.kpiCard}>
      <small className={styles.kpiLabel}>{label}</small>
      <b className={styles.kpiValue}>{value}</b>
      <span className={styles.kpiNote}>{note}</span>
    </article>
  )
}

export function AuditBody({
  imApi,
  format,
  t,
  room,
  actor,
  actors,
  onActor,
}: {
  readonly imApi: ImApiClient
  readonly format: WebFormatService
  readonly t: TranslateFn
  readonly room: ImRoom
  readonly actor: string
  readonly actors: readonly string[]
  readonly onActor: (actor: string) => void
}) {
  const audit = useAsyncLoad(
    (signal) => imApi.fetchRoomAudit(room.room_id, actor, signal),
    [imApi, room.room_id, actor],
  )
  const roomView = audit.data ?? {}
  const messages = Array.isArray(roomView.messages) ? roomView.messages.map(asRecord) : []
  const actorList = [...new Set([actor, ...actors])]

  return (
    <div className={styles.auditPanel} role="region" aria-label={t('只读 Transcript Audit')}>
      <label className={styles.actorSelect}>
        <span>{t('审计主体')}</span>
        <Select
          value={actor}
          onChange={onActor}
          options={actorList.map((value) => ({ value, label: value }))}
        />
      </label>
      <div className={styles.auditBoundary}>
        <Lock size={14} />
        {t('本机成员身份通过 actor 参数校验；内容为端到端加密审计副本。')}
      </div>
      {audit.loading && !audit.data ? (
        <LoadState t={t} />
      ) : audit.error && !audit.data ? (
        <LoadState error={audit.error} t={t} onRetry={() => void audit.reload()} />
      ) : messages.length ? (
        <div className={styles.auditMessages}>
          {messages.map((message, index) => (
            <article className={styles.auditMessage} key={text(message.message_id, String(index))}>
              <header className={styles.auditMessageHeader}>
                <b className={styles.auditMessageSpeaker}>
                  {text(
                    message.speaker_name,
                    text(message.speaker_actor, text(message.speaker_node_id)),
                  )}
                </b>
                <code className={styles.auditMessageSeq}>seq {num(message.seq)}</code>
                <time className={styles.auditMessageTime}>
                  {message.created_at ? format.dateTime(String(message.created_at)) : '—'}
                </time>
              </header>
              <p className={styles.auditMessageBody}>{text(message.content, '')}</p>
            </article>
          ))}
        </div>
      ) : (
        <EmptyBox label={t('没有可审计的消息。')} />
      )}
    </div>
  )
}

export function AuditModal({
  imApi,
  format,
  t,
  room,
  actor,
  actors,
  onActor,
  onClose,
}: {
  readonly imApi: ImApiClient
  readonly format: WebFormatService
  readonly t: TranslateFn
  readonly room: ImRoom
  readonly actor: string
  readonly actors: readonly string[]
  readonly onActor: (actor: string) => void
  readonly onClose: () => void
}) {
  return (
    <Drawer
      size="lg"
      closeLabel={t('关闭')}
      eyebrow={t('只读 Transcript Audit')}
      title={roomName(room)}
      description={t('严格只读审计；Admin 不提供发言或消息修改操作。')}
      onDismiss={onClose}
    >
      <AuditBody
        imApi={imApi}
        format={format}
        t={t}
        room={room}
        actor={actor}
        actors={actors}
        onActor={onActor}
      />
    </Drawer>
  )
}
