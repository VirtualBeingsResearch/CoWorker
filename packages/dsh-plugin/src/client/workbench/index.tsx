import { useEffect, useId, useMemo, useRef, useState } from 'react'
import {
  record,
  WORKBENCH_ERROR_CODES,
  type PairState,
  type WorkbenchInstanceStatus,
  type WorkbenchModelOptions,
  type WorkbenchStatus,
} from '../../host/workbench/contracts.js'

import { createWorkbenchApi, type LocalStatus } from './api.js'
export { createWorkbenchApi } from './api.js'

type Translate = (key: string, params?: Record<string, string | number>) => string

function errorKey(error: unknown): string {
  const code = (error instanceof Error || record(error)) && 'code' in error ? error.code : undefined
  return `workbench.error.${WORKBENCH_ERROR_CODES.find((known) => known === code) ?? 'unavailable'}`
}

type WorkbenchApi = ReturnType<typeof createWorkbenchApi>
type Action = (signal: AbortSignal) => Promise<WorkbenchStatus>

function instancesFor(data: WorkbenchStatus, t: Translate): WorkbenchInstanceStatus[] {
  return (
    data.instances ?? [
      { id: 'local-default', name: t('workbench.local'), kind: 'local', local: data.local },
      {
        id: 'remote-default',
        name: t('workbench.remote'),
        kind: 'remote',
        ...(data.remote ? { remote: data.remote } : {}),
      },
    ]
  )
}

function instanceName(instance: WorkbenchInstanceStatus, t: Translate) {
  if (instance.id === 'local-default' && instance.name === 'Local CoWorker')
    return t('workbench.local')
  if (instance.id === 'remote-default' && instance.name === 'Remote CoWorker')
    return t('workbench.remote')
  return instance.name
}

function pendingReviews(instance: WorkbenchInstanceStatus) {
  return instance.kind === 'local'
    ? (instance.local.commandBridge?.reviews.filter((review) => !review.ownerAccepted).length ?? 0)
    : 0
}

export function WorkbenchPanel({
  api,
  t,
  locale,
}: {
  api: WorkbenchApi
  t: Translate
  locale: string
}) {
  const title = useId()
  const [data, setData] = useState<WorkbenchStatus>()
  const [selectedId, setSelectedId] = useState('local-default')
  const selectionRevision = useRef(0)
  const [pending, setPending] = useState(false)
  const active = useRef<AbortController>()
  const actionRevision = useRef(0)
  const scope = useRef<AbortController>()
  const [failure, setFailure] = useState<{ key: string; target?: string }>()
  const [adding, setAdding] = useState(false)
  const [newKind, setNewKind] = useState<'local' | 'remote'>('local')
  const [newName, setNewName] = useState('')
  const [reviewTarget, setReviewTarget] = useState<string>()
  const instances = data ? instancesFor(data, t) : []
  const selected = instances.find((instance) => instance.id === selectedId) ?? instances[0]
  const reviewCount = instances.reduce((count, instance) => count + pendingReviews(instance), 0)
  const needsPolling = instances.some((instance) =>
    instance.kind === 'remote'
      ? instance.remote !== undefined
      : Boolean(
          instance.local.commandBridge?.active ||
          instance.local.state === 'running' ||
          instance.local.state === 'starting' ||
          instance.local.state === 'stopping',
        ),
  )

  function select(id: string) {
    selectionRevision.current++
    setSelectedId(id)
    setReviewTarget(undefined)
    setAdding(false)
    setNewName('')
    setFailure(undefined)
  }

  useEffect(() => {
    const controller = new AbortController()
    scope.current = controller
    actionRevision.current++
    setData(undefined)
    setFailure(undefined)
    setPending(false)
    active.current = undefined
    const revision = actionRevision.current
    void api
      .status(controller.signal)
      .then((response) => {
        if (!controller.signal.aborted && actionRevision.current === revision) setData(response)
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted && actionRevision.current === revision)
          setFailure({ key: errorKey(error) })
      })
    return () => {
      controller.abort()
      if (scope.current === controller) scope.current = undefined
    }
  }, [api])

  async function run(action: Action, target?: string): Promise<WorkbenchStatus | undefined> {
    const controller = scope.current
    if (!controller || controller.signal.aborted || active.current) return
    active.current = controller
    const signal = controller.signal
    const revision = ++actionRevision.current
    const selection = selectionRevision.current
    setPending(true)
    setFailure(undefined)
    const current = () =>
      !signal.aborted && scope.current === controller && revision === actionRevision.current
    try {
      const response = await action(signal)
      if (!current()) return
      setData(response)
      return response
    } catch (error) {
      if (current()) {
        if (selectionRevision.current === selection || target === undefined)
          setFailure({ key: errorKey(error), target })
        // A mutation may complete before a later step fails.
        await api
          .status(signal)
          .then((response) => {
            if (current()) setData(response)
          })
          .catch(() => undefined)
      }
    } finally {
      if (active.current === controller) active.current = undefined
      if (current()) setPending(false)
    }
  }

  useEffect(() => {
    if (!needsPolling) return
    const controller = new AbortController()
    let polling = false
    const timer = setInterval(() => {
      if (active.current || polling) return
      polling = true
      const revision = actionRevision.current
      void api
        .status(controller.signal)
        .then((response) => {
          if (!controller.signal.aborted && actionRevision.current === revision) setData(response)
        })
        .catch(() => undefined)
        .finally(() => {
          polling = false
        })
    }, 2_000)
    return () => {
      clearInterval(timer)
      controller.abort()
    }
  }, [api, needsPolling])

  return (
    <section className="cwwb" aria-labelledby={title}>
      <style>{styles}</style>
      <header className="cwwb-row cwwb-head">
        <h1 id={title}>{t('workbench.title')}</h1>
        <div className="cwwb-actions">
          {reviewCount > 0 && (
            <button
              type="button"
              onClick={() => {
                const target =
                  selected && pendingReviews(selected)
                    ? selected
                    : instances.find((instance) => pendingReviews(instance) > 0)
                if (target) {
                  select(target.id)
                  setReviewTarget(target.id)
                }
              }}
            >
              {t('workbench.commands.jumpToReviews')} ({reviewCount})
            </button>
          )}
          <button type="button" onClick={() => void run(api.status)} disabled={pending}>
            {t('workbench.refresh')}
          </button>
        </div>
      </header>
      {pending && <p role="status">{t('workbench.working')}</p>}
      {failure && (!failure.target || failure.target === selected?.id) && (
        <p role="alert" className="cwwb-error">
          {t(failure.key)}
        </p>
      )}
      {!data && !failure && <p role="status">{t('workbench.loading')}</p>}
      {data && (
        <div className="cwwb-card cwwb-picker">
          <div className="cwwb-row">
            <label className="cwwb-picker-label">
              {t('workbench.instances')}
              <select
                value={selected?.id ?? ''}
                aria-label={t('workbench.chooseInstance')}
                onChange={(event) => select(event.target.value)}
                disabled={instances.length === 0}
              >
                {instances.length === 0 && (
                  <option value="">{t('workbench.chooseInstance')}</option>
                )}
                {instances.map((instance) => {
                  const count = pendingReviews(instance)
                  const state =
                    instance.kind === 'local'
                      ? t(`workbench.state.${instance.local.state}`)
                      : t(
                          instance.remote
                            ? 'workbench.remoteConnected'
                            : 'workbench.remoteDisconnected',
                        )
                  return (
                    <option key={instance.id} value={instance.id}>
                      {instanceName(instance, t)} · {t(`workbench.kind.${instance.kind}`)} · {state}
                      {count > 0 ? ` · ${t('workbench.instanceReviewCount', { count })}` : ''}
                    </option>
                  )
                })}
              </select>
            </label>
            {data.instances !== undefined && (
              <button
                type="button"
                aria-expanded={adding}
                onClick={() => {
                  setAdding(!adding)
                  setNewName('')
                  setFailure(undefined)
                }}
                disabled={pending}
              >
                {t(adding ? 'workbench.cancel' : 'workbench.addInstance')}
              </button>
            )}
          </div>
          {instances.length === 0 && <p className="cwwb-muted">{t('workbench.noInstances')}</p>}
          {adding && data.instances !== undefined && (
            <form
              className="cwwb-fields"
              onSubmit={async (event) => {
                event.preventDefault()
                const before = new Set(instances.map((instance) => instance.id))
                const revision = selectionRevision.current
                const response = await run((signal) =>
                  api.addInstance({ kind: newKind, name: newName.trim() }, signal),
                )
                if (response && revision === selectionRevision.current) {
                  const created = response.instances?.find((instance) => !before.has(instance.id))
                  if (created) select(created.id)
                  else {
                    setAdding(false)
                    setNewName('')
                  }
                }
              }}
            >
              <label>
                {t('workbench.instanceKind')}
                <select
                  value={newKind}
                  disabled={pending}
                  onChange={(event) =>
                    setNewKind(event.target.value === 'remote' ? 'remote' : 'local')
                  }
                >
                  <option value="local">{t('workbench.kind.local')}</option>
                  <option value="remote">{t('workbench.kind.remote')}</option>
                </select>
              </label>
              <label>
                {t('workbench.instanceName')}
                <input
                  required
                  maxLength={80}
                  value={newName}
                  disabled={pending}
                  onChange={(event) => setNewName(event.target.value)}
                />
              </label>
              <button type="submit" disabled={pending || !newName.trim()}>
                {t('workbench.addInstance')}
              </button>
            </form>
          )}
        </div>
      )}
      {selected && data && (
        <WorkbenchInstancePanel
          key={`${data.instances === undefined ? 'legacy' : 'instance'}:${selected.id}`}
          instance={selected}
          api={api}
          t={t}
          locale={locale}
          llmAvailable={data.llmAvailable}
          multi={data.instances !== undefined}
          pending={pending}
          run={(action) => run(action, selected.id)}
          focusReviews={reviewTarget === selected.id}
          onReviewFocus={() => setReviewTarget(undefined)}
        />
      )}
    </section>
  )
}

function WorkbenchInstancePanel({
  instance,
  api,
  t,
  locale,
  llmAvailable,
  multi,
  pending,
  run,
  focusReviews,
  onReviewFocus,
}: {
  instance: WorkbenchInstanceStatus
  api: WorkbenchApi
  t: Translate
  locale: string
  llmAvailable: boolean
  multi: boolean
  pending: boolean
  run: (action: Action) => Promise<WorkbenchStatus | undefined>
  focusReviews: boolean
  onReviewFocus: () => void
}) {
  const reviewHeading = useRef<HTMLHeadingElement>(null)
  const expiryFormat = useMemo(() => {
    const options: Intl.DateTimeFormatOptions = { dateStyle: 'medium', timeStyle: 'medium' }
    try {
      return new Intl.DateTimeFormat(locale, options)
    } catch {
      return new Intl.DateTimeFormat(undefined, options)
    }
  }, [locale])
  const localTitle = useId()
  const remoteTitle = useId()
  const instanceId = multi ? instance.id : undefined
  const [modelError, setModelError] = useState<string>()
  const [localToken, setLocalToken] = useState('')
  const [useModel, setUseModel] = useState(false)
  const [provider, setProvider] = useState('')
  const [selectedModel, setModel] = useState('')
  const [catalog, setCatalog] = useState<WorkbenchModelOptions>({ providers: [], models: [] })
  const [remoteUrl, setRemoteUrl] = useState('')
  const [remoteToken, setRemoteToken] = useState('')
  const [settings, setSettings] = useState(false)
  const [name, setName] = useState(() => instanceName(instance, t))
  const [entryPoint, setEntryPoint] = useState(() =>
    instance.kind === 'local' ? (instance.entryPoint ?? '') : '',
  )
  const [confirmRemove, setConfirmRemove] = useState(false)

  useEffect(() => {
    if (!focusReviews || !reviewHeading.current) return
    reviewHeading.current.focus()
    onReviewFocus()
  }, [focusReviews, onReviewFocus])

  useEffect(() => {
    if (!useModel) return
    const controller = new AbortController()
    setModelError(undefined)
    void api
      .models(provider, controller.signal)
      .then((response) => {
        if (!controller.signal.aborted) setCatalog(response)
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) setModelError(errorKey(error))
      })
    return () => controller.abort()
  }, [api, provider, useModel])

  const local: LocalStatus | undefined = instance.kind === 'local' ? instance.local : undefined
  const remote = instance.kind === 'remote' ? instance.remote : undefined
  const commandActive = local?.commandBridge?.active === true
  const localReady = local?.state === 'running'
  const localCanStart = local?.state === 'stopped' || local?.state === 'failed'
  const canEdit = instance.kind === 'remote' || localCanStart
  const storedEntry = instance.kind === 'local' ? (instance.entryPoint ?? '') : ''
  function pairStatus(value: PairState) {
    if (value === 'idle') return null
    return (
      <p className="cwwb-muted" role="status">
        {t(value === 'paired' ? 'workbench.paired' : `workbench.error.${value}`)}
      </p>
    )
  }
  return (
    <section className="cwwb-card" aria-labelledby={local ? localTitle : remoteTitle}>
      {local && (
        <>
          <div className="cwwb-row">
            <h2 id={localTitle}>{instanceName(instance, t)}</h2>
            <strong>{t(`workbench.state.${local.state}`)}</strong>
          </div>
          {local.failure && (
            <p role="alert" className="cwwb-error">
              {t(`workbench.error.${local.failure}`)}
            </p>
          )}
          {local.state === 'starting' && (
            <button
              type="button"
              disabled={pending}
              onClick={() => void run((signal) => api.stop(signal, instanceId))}
            >
              {t('workbench.stop')}
            </button>
          )}
          {!local.configured && <p className="cwwb-muted">{t('workbench.localUnconfigured')}</p>}
          {local.configured && localCanStart && (
            <form
              className="cwwb-fields"
              onSubmit={(event) => {
                event.preventDefault()
                const payload = {
                  adminToken: localToken,
                  background: multi,
                  ...(useModel ? { model: { provider, model: selectedModel } } : {}),
                }
                setLocalToken('')
                void run((signal) => api.start(payload, signal, instanceId))
              }}
            >
              <label>
                {t('workbench.localAdminToken')}
                <input
                  type="password"
                  autoComplete="new-password"
                  required
                  minLength={16}
                  value={localToken}
                  maxLength={4096}
                  onChange={(event) => setLocalToken(event.target.value)}
                />
              </label>
              <p className="cwwb-muted">{t('workbench.localAdminHelp')}</p>
              {llmAvailable && (
                <label className="cwwb-checkbox">
                  <input
                    type="checkbox"
                    checked={useModel}
                    onChange={(event) => setUseModel(event.target.checked)}
                  />
                  {t('workbench.useModel')}
                </label>
              )}
              {useModel && (
                <>
                  <label>
                    {t('workbench.provider')}
                    <select
                      required
                      value={provider}
                      onChange={(event) => {
                        setProvider(event.target.value)
                        setModel('')
                        setCatalog((prior) => ({ ...prior, models: [] }))
                      }}
                    >
                      <option value="">{t('workbench.chooseProvider')}</option>
                      {catalog.providers.map((item) => (
                        <option key={item.id} value={item.id}>
                          {item.name}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label>
                    {t('workbench.model')}
                    <select
                      required
                      value={selectedModel}
                      onChange={(event) => setModel(event.target.value)}
                    >
                      <option value="">{t('workbench.chooseModel')}</option>
                      {catalog.models.map((item) => (
                        <option key={item.id} value={item.id}>
                          {item.name}
                        </option>
                      ))}
                    </select>
                  </label>
                  {modelError && (
                    <p role="alert" className="cwwb-error">
                      {t(modelError)}
                    </p>
                  )}
                </>
              )}
              <button
                type="submit"
                disabled={pending || (useModel && (!provider || !selectedModel))}
              >
                {t('workbench.start')}
              </button>
            </form>
          )}
          {localReady && (
            <>
              {local.model && (
                <p className="cwwb-muted">
                  {t('workbench.model')} {local.model.provider}/{local.model.model}
                </p>
              )}
              {pairStatus(local.pairing)}
              <div className="cwwb-actions">
                {local.adminUrl && (
                  <a href={local.adminUrl} target="_blank" rel="noopener noreferrer">
                    {t('workbench.openAdmin')}
                  </a>
                )}
                <button
                  type="button"
                  disabled={pending}
                  onClick={() => void run((signal) => api.pair('local', signal, instanceId))}
                >
                  {t('workbench.pair')}
                </button>
                <button
                  type="button"
                  disabled={pending}
                  onClick={() => void run((signal) => api.stop(signal, instanceId))}
                >
                  {t('workbench.stop')}
                </button>
              </div>
              {local.commandBridge && (
                <div className="cwwb-command">
                  <h3 ref={reviewHeading} tabIndex={-1}>
                    {t('workbench.commands.title')}
                  </h3>
                  <p className="cwwb-muted">{t('workbench.commands.help')}</p>
                  <button
                    type="button"
                    disabled={pending}
                    onClick={() =>
                      void run((signal) =>
                        commandActive
                          ? api.disableCommands(signal, instanceId)
                          : api.enableCommands(signal, instanceId),
                      )
                    }
                  >
                    {t(commandActive ? 'workbench.commands.disable' : 'workbench.commands.enable')}
                  </button>
                  {commandActive && local.commandBridge.reviews.length === 0 && (
                    <p className="cwwb-muted" role="status">
                      {t('workbench.commands.empty')}
                    </p>
                  )}
                  {local.commandBridge.reviews.map((review) => (
                    <div className="cwwb-review" key={review.id}>
                      <strong>{t(`workbench.commands.${review.operation}`)}</strong>
                      <time
                        className="cwwb-muted"
                        dateTime={new Date(review.expiresAt).toISOString()}
                      >
                        {t('workbench.commands.expiresAt', {
                          time: expiryFormat.format(review.expiresAt),
                        })}
                      </time>
                      {review.sessionId && <code>{review.sessionId}</code>}
                      {review.prompt && (
                        <pre className="cwwb-review-text" tabIndex={0}>
                          {review.prompt}
                        </pre>
                      )}
                      {review.messages && (
                        <pre className="cwwb-review-text" tabIndex={0}>
                          {review.messages.length > 0
                            ? review.messages
                                .map(
                                  (message) =>
                                    `${t(`workbench.commands.role.${message.role}`)}\n${message.text}`,
                                )
                                .join('\n\n')
                            : t('workbench.commands.noMessages')}
                        </pre>
                      )}
                      <p className="cwwb-muted" role="status">
                        {t(
                          review.peerAccepted
                            ? 'workbench.commands.peerAccepted'
                            : 'workbench.commands.peerPending',
                        )}
                      </p>
                      <div className="cwwb-actions">
                        <button
                          type="button"
                          disabled={pending || review.ownerAccepted}
                          onClick={() =>
                            void run((signal) =>
                              api.reviewCommand(review.id, 'accept', signal, instanceId),
                            )
                          }
                        >
                          {t(
                            review.ownerAccepted
                              ? 'workbench.commands.accepted'
                              : 'workbench.commands.accept',
                          )}
                        </button>
                        <button
                          type="button"
                          disabled={pending}
                          onClick={() =>
                            void run((signal) =>
                              api.reviewCommand(review.id, 'decline', signal, instanceId),
                            )
                          }
                        >
                          {t('workbench.commands.decline')}
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </>
          )}
        </>
      )}
      {instance.kind === 'remote' && (
        <>
          <div className="cwwb-row">
            <h2 id={remoteTitle}>{instanceName(instance, t)}</h2>
            <strong>
              {t(remote ? 'workbench.remoteConnected' : 'workbench.remoteDisconnected')}
            </strong>
          </div>
          <p className="cwwb-muted">{t('workbench.remoteHelp')}</p>
          {remote && (
            <>
              <p className="cwwb-muted">{new URL(remote.adminUrl).origin}</p>
              {remote.pairing === 'idle' ? (
                <p className="cwwb-muted" role="status">
                  {t('workbench.pairingUnverified')}
                </p>
              ) : (
                pairStatus(remote.pairing)
              )}
              <div className="cwwb-actions">
                <a href={remote.adminUrl} target="_blank" rel="noopener noreferrer">
                  {t('workbench.openAdmin')}
                </a>
                {remote.canPair && (
                  <button
                    type="button"
                    disabled={pending}
                    onClick={() => void run((signal) => api.pair('remote', signal, instanceId))}
                  >
                    {t('workbench.pair')}
                  </button>
                )}
                <button
                  type="button"
                  disabled={pending}
                  onClick={() => void run((signal) => api.removeRemote(signal, instanceId))}
                >
                  {t('workbench.removeRemote')}
                </button>
              </div>
            </>
          )}
          <form
            className="cwwb-fields"
            onSubmit={(event) => {
              event.preventDefault()
              const payload = { url: remoteUrl, adminToken: remoteToken }
              setRemoteToken('')
              void run((signal) => api.saveRemote(payload, signal, instanceId))
            }}
          >
            <label>
              {t('workbench.remoteUrl')}
              <input
                type="url"
                required
                value={remoteUrl}
                maxLength={1024}
                placeholder="https://"
                onChange={(event) => setRemoteUrl(event.target.value)}
              />
            </label>
            <label>
              {t('workbench.remoteAdminToken')}
              <input
                type="password"
                autoComplete="new-password"
                required
                value={remoteToken}
                maxLength={4096}
                onChange={(event) => setRemoteToken(event.target.value)}
              />
            </label>
            <button type="submit" disabled={pending}>
              {t('workbench.saveRemote')}
            </button>
          </form>
        </>
      )}
      {multi && (
        <div className="cwwb-command">
          <button
            type="button"
            aria-expanded={settings}
            onClick={() => {
              setName(instanceName(instance, t))
              setEntryPoint(storedEntry)
              setConfirmRemove(false)
              setSettings(!settings)
            }}
            disabled={pending}
          >
            {t('workbench.instanceSettings')}
          </button>
          {local?.resolvedEntryPoint && (
            <details className="cwwb-entry-info">
              <summary>
                {t('workbench.resolvedEntryPoint')}
                {local.entrySource ? ` · ${t(`workbench.entrySource.${local.entrySource}`)}` : ''}
              </summary>
              <code>{local.resolvedEntryPoint}</code>
            </details>
          )}
          {settings && (
            <>
              <form
                className="cwwb-fields"
                onSubmit={async (event) => {
                  event.preventDefault()
                  if (!canEdit || pending) return
                  const response = await run((signal) =>
                    api.updateInstance(
                      instance.id,
                      {
                        ...(name.trim() === instanceName(instance, t) ? {} : { name: name.trim() }),
                        ...(instance.kind === 'local' && entryPoint.trim() !== storedEntry
                          ? { entryPoint: entryPoint.trim() || null }
                          : {}),
                      },
                      signal,
                    ),
                  )
                  if (response) setSettings(false)
                }}
              >
                <label>
                  {t('workbench.instanceName')}
                  <input
                    required
                    maxLength={80}
                    value={name}
                    disabled={pending || !canEdit}
                    onChange={(event) => setName(event.target.value)}
                  />
                </label>
                {instance.kind === 'local' && (
                  <>
                    <label>
                      {t('workbench.entryPoint')}
                      <input
                        value={entryPoint}
                        disabled={pending || !canEdit}
                        onChange={(event) => setEntryPoint(event.target.value)}
                      />
                    </label>
                    <p className="cwwb-muted">{t('workbench.entryHelp')}</p>
                  </>
                )}
                <button
                  type="submit"
                  disabled={
                    pending ||
                    !canEdit ||
                    !name.trim() ||
                    (name.trim() === instanceName(instance, t) && entryPoint.trim() === storedEntry)
                  }
                >
                  {t('workbench.saveSettings')}
                </button>
              </form>
              {confirmRemove ? (
                <div className="cwwb-confirm">
                  <p role="status">
                    {t(
                      instance.kind === 'local'
                        ? 'workbench.confirmRemoveLocal'
                        : 'workbench.confirmRemoveRemote',
                      { name: instanceName(instance, t) },
                    )}
                  </p>
                  <div className="cwwb-actions">
                    <button
                      type="button"
                      onClick={() => setConfirmRemove(false)}
                      disabled={pending}
                    >
                      {t('workbench.cancel')}
                    </button>
                    <button
                      className="cwwb-error"
                      type="button"
                      disabled={pending || !canEdit}
                      onClick={() => void run((signal) => api.removeInstance(instance.id, signal))}
                    >
                      {t('workbench.confirmRemove')}
                    </button>
                  </div>
                </div>
              ) : (
                <button
                  type="button"
                  disabled={pending || !canEdit}
                  onClick={() => setConfirmRemove(true)}
                >
                  {t('workbench.removeInstance')}
                </button>
              )}
            </>
          )}
        </div>
      )}
    </section>
  )
}

const styles = `
.cwwb { display: grid; gap: 16px; max-inline-size: 960px; margin-inline: auto; padding: 20px clamp(12px, 4%, 32px); overflow-wrap: anywhere; }
.cwwb-card { min-width: 0; display: grid; gap: 12px; border: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-layer-1); border-radius: var(--cwi-radius); padding: 16px; }
.cwwb-picker-label { flex: 1 1 220px; min-width: 0; display: grid; gap: 6px; }
.cwwb-picker-label select { width: 100%; min-width: 0; }
.cwwb-entry-info { width: 100%; min-width: 0; }
.cwwb-entry-info summary { cursor: pointer; color: var(--dsw-alias-label-secondary); }
.cwwb-entry-info code { display: block; padding-top: 6px; overflow-wrap: anywhere; }
.cwwb-confirm { display: grid; gap: 8px; }
.cwwb-confirm p { margin: 0; }
.cwwb-row { display: flex; flex-wrap: wrap; gap: 8px; justify-content: space-between; align-items: center; }
.cwwb-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; }
.cwwb-fields { display: grid; justify-items: start; gap: 10px; }
.cwwb-fields label { width: min(100%, 460px); display: grid; gap: 6px; }
.cwwb-fields .cwwb-checkbox { display: flex; align-items: center; width: auto; }
.cwwb .cwwb-muted { color: var(--dsw-alias-label-secondary); }
.cwwb a { color: var(--dsw-alias-state-business-primary); text-decoration: underline; }
.cwwb-command, .cwwb-review { display: grid; gap: 8px; justify-items: start; border-top: 1px solid var(--dsw-alias-border-l2); padding-top: 12px; }
.cwwb-command h3 { margin: 0; font-size: 1rem; }
.cwwb-review { width: 100%; min-width: 0; }
.cwwb-review-text { box-sizing: border-box; width: 100%; max-height: 12em; overflow: auto; margin: 0; padding: 10px; white-space: pre-wrap; background: var(--dsw-alias-bg-module-platform); }
.cwwb .cwwb-error { color: var(--dsw-alias-state-error-primary); }
`
