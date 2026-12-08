import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  record,
  WORKBENCH_ERROR_CODES,
  type PairState,
  type WorkbenchInstanceStatus,
  type WorkbenchModelOptions,
  type WorkbenchStatus,
} from '../../host/workbench/contracts.js'

import {
  createWorkbenchApi,
  instanceSettingsPatch,
  reconcileRemoteCredential,
  type LocalStatus,
  type RemoteCredentialDraft,
} from './api.js'
import { createStatusReader } from './statusReader.js'
export { createWorkbenchApi } from './api.js'

type Translate = (key: string, params?: Record<string, string | number>) => string

function errorKey(error: unknown): string {
  const code = (error instanceof Error || record(error)) && 'code' in error ? error.code : undefined
  return `workbench.error.${WORKBENCH_ERROR_CODES.find((known) => known === code) ?? 'unavailable'}`
}

type WorkbenchApi = ReturnType<typeof createWorkbenchApi>
type Action = (signal: AbortSignal) => Promise<WorkbenchStatus>
const addTarget = Symbol('addInstance')
type ActionTarget = string | typeof addTarget

type PanelScope = {
  controller: AbortController
  active: Set<ActionTarget>
  refresh(fresh?: boolean): Promise<void>
}

function changedTarget<T>(
  states: ReadonlyMap<ActionTarget, T>,
  target: ActionTarget,
  value?: T,
): Map<ActionTarget, T> {
  const next = new Map(states)
  if (value === undefined) next.delete(target)
  else next.set(target, value)
  return next
}

function canRestoreFocus(control: HTMLElement): boolean {
  const document = control.ownerDocument
  return control.contains(document.activeElement) || document.activeElement === document.body
}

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

function remoteStatusKey(instance: Extract<WorkbenchInstanceStatus, { kind: 'remote' }>) {
  if (instance.bindingUnavailable) return 'workbench.remoteBindingUnavailable'
  return instance.remote ? 'workbench.remoteConnected' : 'workbench.remoteDisconnected'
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
  const [pending, setPending] = useState<ReadonlyMap<ActionTarget, true>>(new Map())
  const [failures, setFailures] = useState<ReadonlyMap<ActionTarget, string>>(new Map())
  const [statusFailure, setStatusFailure] = useState<string>()
  const [refreshing, setRefreshing] = useState(false)
  const scope = useRef<PanelScope>()
  const instanceSelect = useRef<HTMLSelectElement>(null)
  const addButton = useRef<HTMLButtonElement>(null)
  const addName = useRef<HTMLInputElement>(null)
  const [adding, setAdding] = useState(false)
  const [newKind, setNewKind] = useState<'local' | 'remote'>('local')
  const [newName, setNewName] = useState('')
  const [reviewTarget, setReviewTarget] = useState<string>()
  const instances = data ? instancesFor(data, t) : []
  const selected = instances.find((instance) => instance.id === selectedId) ?? instances[0]
  const reviewCount = instances.reduce((count, instance) => count + pendingReviews(instance), 0)
  const needsPolling = instances.some((instance) =>
    instance.kind === 'remote'
      ? instance.remote !== undefined || instance.bindingUnavailable === true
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
  }

  useEffect(() => {
    const controller = new AbortController()
    const current: PanelScope = {
      controller,
      active: new Set(),
      refresh: createStatusReader(
        controller.signal,
        api.status,
        (response) => {
          setData(response)
          setStatusFailure(undefined)
        },
        (error) => setStatusFailure(errorKey(error)),
      ),
    }
    scope.current = current
    setData(undefined)
    setFailures(new Map())
    setPending(new Map())
    setStatusFailure(undefined)
    setRefreshing(false)
    void current.refresh()
    return () => {
      controller.abort()
      if (scope.current === current) scope.current = undefined
    }
  }, [api])

  async function refresh() {
    const current = scope.current
    if (!current) return
    setRefreshing(true)
    await current.refresh(true)
    if (scope.current === current) setRefreshing(false)
  }

  async function run(action: Action, target: ActionTarget): Promise<WorkbenchStatus | undefined> {
    const current = scope.current
    if (!current || current.active.has(target)) return
    const { signal } = current.controller
    if (signal.aborted) return
    current.active.add(target)
    setPending((prior) => changedTarget(prior, target, true))
    setFailures((prior) => changedTarget(prior, target))
    let response: WorkbenchStatus | undefined
    try {
      response = await action(signal)
    } catch (error) {
      if (!signal.aborted) setFailures((prior) => changedTarget(prior, target, errorKey(error)))
    } finally {
      if (!signal.aborted) {
        // A failed action may also have changed the Host before returning its error.
        await current.refresh(true)
        current.active.delete(target)
        if (!signal.aborted) setPending((prior) => changedTarget(prior, target))
      }
    }
    return signal.aborted ? undefined : response
  }

  const shouldPoll = needsPolling || pending.size > 0 || statusFailure !== undefined
  useEffect(() => {
    if (!shouldPoll) return
    const timer = setInterval(() => void scope.current?.refresh(), 2_000)
    return () => clearInterval(timer)
  }, [shouldPoll])

  useEffect(() => {
    if (adding) addName.current?.focus()
  }, [adding])

  const [focusPickerRequested, setFocusPickerRequested] = useState(false)
  function focusPicker() {
    setFocusPickerRequested(true)
  }
  useEffect(() => {
    if (!focusPickerRequested) return
    setFocusPickerRequested(false)
    if (instanceSelect.current?.disabled) addButton.current?.focus()
    else instanceSelect.current?.focus()
  }, [focusPickerRequested])

  const addPending = pending.has(addTarget)
  const selectedPending = selected ? pending.has(selected.id) : false
  const selectedFailure = selected ? failures.get(selected.id) : undefined
  const addFailure = failures.get(addTarget)

  return (
    <section className="cwim-page cwwb" aria-labelledby={title}>
      <style>{styles}</style>
      <header className="cwwb-row cwwb-head">
        <div className="cwwb-title">
          <h1 id={title}>{t('workbench.title')}</h1>
          <p className="cwwb-muted">{t('workbench.description')}</p>
        </div>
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
          <button type="button" onClick={() => void refresh()} disabled={refreshing}>
            {t('workbench.refresh')}
          </button>
        </div>
      </header>
      {refreshing && <p role="status">{t('workbench.working')}</p>}
      {statusFailure && (
        <p role="alert" className="cwwb-error">
          {t(statusFailure)}
        </p>
      )}
      {!data && !statusFailure && <p role="status">{t('workbench.loading')}</p>}
      {data && (
        <div className="cwwb-card cwwb-picker">
          <div className="cwwb-row">
            <label className="cwwb-picker-label">
              {t('workbench.instances')}
              <select
                ref={instanceSelect}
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
                      : t(remoteStatusKey(instance))
                  return (
                    <option key={instance.id} value={instance.id}>
                      {instanceName(instance, t)} · {t(`workbench.kind.${instance.kind}`)} · {state}
                      {count > 0 ? ` · ${t('workbench.instanceReviewCount', { count })}` : ''}
                      {pending.has(instance.id)
                        ? ` · ${t('workbench.working')}`
                        : failures.has(instance.id)
                          ? ` · ${t('workbench.instanceActionFailed')}`
                          : ''}
                    </option>
                  )
                })}
              </select>
            </label>
            {data.instances !== undefined && (
              <button
                ref={addButton}
                type="button"
                aria-expanded={adding}
                onClick={() => {
                  setAdding(!adding)
                  setNewName('')
                  setFailures((prior) => changedTarget(prior, addTarget))
                }}
                disabled={addPending}
              >
                {t(adding ? 'workbench.cancel' : 'workbench.addInstance')}
              </button>
            )}
          </div>
          {instances.length === 0 && <p className="cwwb-muted">{t('workbench.noInstances')}</p>}
          {addPending && <p role="status">{t('workbench.working')}</p>}
          {addFailure && (
            <p role="alert" className="cwwb-error">
              {t(addFailure)}
            </p>
          )}
          {adding && data.instances !== undefined && (
            <form
              className="cwwb-fields"
              onSubmit={async (event) => {
                event.preventDefault()
                const form = event.currentTarget
                const before = new Set(instances.map((instance) => instance.id))
                const revision = selectionRevision.current
                const response = await run(
                  (signal) => api.addInstance({ kind: newKind, name: newName.trim() }, signal),
                  addTarget,
                )
                if (!response || revision !== selectionRevision.current) return
                const matches = response.instances?.filter(
                  (instance) =>
                    !before.has(instance.id) &&
                    instance.kind === newKind &&
                    instance.name === newName.trim(),
                )
                const id =
                  response.createdInstanceId ?? (matches?.length === 1 ? matches[0]?.id : undefined)
                if (id) select(id)
                else {
                  setAdding(false)
                  setNewName('')
                }
                const document = form.ownerDocument
                if (
                  form.contains(document.activeElement) ||
                  document.activeElement === document.body
                )
                  focusPicker()
              }}
            >
              <label>
                {t('workbench.instanceKind')}
                <select
                  value={newKind}
                  disabled={addPending}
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
                  ref={addName}
                  required
                  maxLength={80}
                  value={newName}
                  disabled={addPending}
                  onChange={(event) => setNewName(event.target.value)}
                />
              </label>
              <button type="submit" disabled={addPending || !newName.trim()}>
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
          pending={selectedPending}
          failure={selectedFailure}
          run={(action) => run(action, selected.id)}
          onRemove={async (control) => {
            const revision = selectionRevision.current
            const response = await run(
              (signal) => api.removeInstance(selected.id, signal),
              selected.id,
            )
            if (response && revision === selectionRevision.current && canRestoreFocus(control))
              focusPicker()
          }}
          focusReviews={reviewTarget === selected.id}
          onReviewFocus={() => setReviewTarget(undefined)}
        />
      )}
    </section>
  )
}

function LocalAdminTokenButton({
  readToken,
  disabled,
  t,
}: {
  readToken: (signal: AbortSignal) => Promise<string>
  disabled: boolean
  t: Translate
}) {
  const copying = useRef<AbortController>()
  const [pending, setPending] = useState(false)
  const [feedback, setFeedback] = useState<'copied' | 'clipboardUnavailable' | 'copyFailed'>()
  const [manualToken, setManualToken] = useState<string>()
  useEffect(() => () => copying.current?.abort(), [])

  async function copy() {
    if (copying.current) return
    const reveal = feedback === 'clipboardUnavailable'
    const controller = new AbortController()
    copying.current = controller
    setPending(true)
    setFeedback(undefined)
    setManualToken(undefined)
    try {
      const token = await readToken(controller.signal)
      if (controller.signal.aborted) return
      if (reveal) {
        setManualToken(token)
      } else {
        try {
          await navigator.clipboard.writeText(token)
          if (!controller.signal.aborted) setFeedback('copied')
        } catch {
          if (!controller.signal.aborted) setFeedback('clipboardUnavailable')
        }
      }
    } catch {
      if (!controller.signal.aborted) setFeedback('copyFailed')
    } finally {
      copying.current = undefined
      if (!controller.signal.aborted) setPending(false)
    }
  }

  return (
    <>
      <button
        type="button"
        disabled={disabled || pending}
        onClick={() => (manualToken ? setManualToken(undefined) : void copy())}
      >
        {t(
          manualToken
            ? 'workbench.hideAdminToken'
            : feedback === 'clipboardUnavailable'
              ? 'workbench.showAdminToken'
              : 'workbench.copyAdminToken',
        )}
      </button>
      {feedback && <span role="status">{t(`workbench.adminToken.${feedback}`)}</span>}
      {manualToken && (
        <label className="cwwb-fields">
          {t('workbench.adminToken.copyManually')}
          <input
            readOnly
            autoComplete="off"
            value={manualToken}
            onFocus={(event) => event.currentTarget.select()}
          />
        </label>
      )}
    </>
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
  failure,
  run,
  onRemove,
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
  failure?: string
  run: (action: Action) => Promise<WorkbenchStatus | undefined>
  onRemove: (control: HTMLButtonElement) => Promise<void>
  focusReviews: boolean
  onReviewFocus: () => void
}) {
  const reviewHeading = useRef<HTMLHeadingElement>(null)
  const localHeading = useRef<HTMLHeadingElement>(null)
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
  const [remoteCredential, setRemoteCredential] = useState<RemoteCredentialDraft>()
  const [settings, setSettings] = useState(false)
  const [nameDraft, setNameDraft] = useState<string>()
  const [entryDraft, setEntryDraft] = useState<string>()
  const [confirmRemove, setConfirmRemove] = useState(false)
  const [disconnectBinding, setDisconnectBinding] = useState<{
    origin: string
    nodeId: string | null
  }>()
  const local: LocalStatus | undefined = instance.kind === 'local' ? instance.local : undefined
  const remote = instance.kind === 'remote' ? instance.remote : undefined
  const bindingUnavailable = instance.kind === 'remote' && instance.bindingUnavailable === true
  const connectedOrigin = remote ? new URL(remote.adminUrl).origin : undefined
  const nodeId = remote?.nodeId ?? null
  const confirmDisconnect =
    disconnectBinding !== undefined &&
    disconnectBinding.origin === connectedOrigin &&
    disconnectBinding.nodeId === nodeId
  const [focusAfterAction, setFocusAfterAction] = useState<
    'settings' | 'remove' | 'disconnect' | 'remoteUrl'
  >()
  const settingsButton = useRef<HTMLButtonElement>(null)
  const removeButton = useRef<HTMLButtonElement>(null)
  const cancelRemoveButton = useRef<HTMLButtonElement>(null)
  const disconnectButton = useRef<HTMLButtonElement>(null)
  const cancelDisconnectButton = useRef<HTMLButtonElement>(null)
  const remoteUrlField = useRef<HTMLInputElement>(null)
  const remoteHeading = useRef<HTMLHeadingElement>(null)
  const remoteControlsHadFocus = useRef(false)

  useLayoutEffect(() => {
    if (!bindingUnavailable) return
    const heading = remoteHeading.current
    const document = heading?.ownerDocument
    const active = document?.activeElement
    const removeActions = cancelRemoveButton.current?.parentElement
    if (
      (remoteControlsHadFocus.current && active === document?.body) ||
      removeActions?.contains(active ?? null)
    ) {
      heading?.focus()
    }
    remoteControlsHadFocus.current = false
    setConfirmRemove(false)
    setDisconnectBinding(undefined)
  }, [bindingUnavailable])

  useEffect(() => {
    if (confirmRemove) cancelRemoveButton.current?.focus()
  }, [confirmRemove])

  useEffect(() => {
    if (!confirmDisconnect) setDisconnectBinding(undefined)
    else cancelDisconnectButton.current?.focus()
  }, [confirmDisconnect])

  useEffect(() => {
    if (pending || !focusAfterAction) return
    const target = {
      settings: settingsButton,
      remove: removeButton,
      disconnect: disconnectButton,
      remoteUrl: remoteUrlField,
    }[focusAfterAction]
    setFocusAfterAction(undefined)
    target.current?.focus()
  }, [pending, focusAfterAction])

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

  const remoteToken = bindingUnavailable
    ? ''
    : (reconcileRemoteCredential(remoteCredential, {
        unavailable: false,
        origin: connectedOrigin,
        nodeId: remote?.nodeId,
      })?.token ?? '')
  useEffect(() => {
    setRemoteCredential((draft) =>
      reconcileRemoteCredential(draft, {
        unavailable: bindingUnavailable,
        origin: connectedOrigin,
        nodeId: remote?.nodeId,
      }),
    )
  }, [bindingUnavailable, connectedOrigin, remote?.nodeId])
  const commandActive = local?.commandBridge?.active === true
  const localReady = local?.state === 'running'
  const localCanStart = local?.state === 'stopped' || local?.state === 'failed'
  const canEdit = instance.kind === 'remote' || localCanStart
  const canRemove = canEdit && !bindingUnavailable && !pending
  const storedEntry = instance.kind === 'local' ? (instance.entryPoint ?? '') : ''
  const storedName = instanceName(instance, t)
  const name = nameDraft ?? storedName
  const entryPoint = entryDraft ?? storedEntry
  const settingsPatch = instanceSettingsPatch(
    { name: storedName, ...(instance.kind === 'local' ? { entryPoint: storedEntry } : {}) },
    { name: nameDraft, entryPoint: entryDraft },
  )
  const canSaveSettings =
    canEdit && !pending && Boolean(name.trim()) && Object.keys(settingsPatch).length > 0
  function stopLocal(control: HTMLButtonElement) {
    if (pending) return
    if (canRestoreFocus(control)) localHeading.current?.focus()
    void run((signal) => api.stop(signal, instanceId))
  }
  function pairStatus(value: PairState) {
    if (value === 'idle') return null
    return (
      <p className="cwwb-muted" role="status">
        {t(value === 'paired' ? 'workbench.paired' : `workbench.error.${value}`)}
      </p>
    )
  }
  const localTokenFields = (
    <>
      <label>
        {t('workbench.localAdminToken')}
        <input
          type="password"
          autoComplete="new-password"
          required={!multi}
          minLength={16}
          value={localToken}
          maxLength={4096}
          onChange={(event) => setLocalToken(event.target.value)}
          onInvalid={(event) => {
            const disclosure = event.currentTarget.closest('details')
            if (disclosure) disclosure.open = true
          }}
        />
      </label>
      <p className="cwwb-muted">
        {t(multi ? 'workbench.localAdminHelp' : 'workbench.localAdminLegacyHelp')}
      </p>
    </>
  )
  return (
    <section className="cwwb-card" aria-labelledby={local ? localTitle : remoteTitle}>
      {pending && <p role="status">{t('workbench.working')}</p>}
      {failure && (
        <p role="alert" className="cwwb-error">
          {t(failure)}
        </p>
      )}
      {local && (
        <>
          <div className="cwwb-row">
            <h2 ref={localHeading} id={localTitle} tabIndex={-1}>
              {instanceName(instance, t)}
            </h2>
            <strong role="status">{t(`workbench.state.${local.state}`)}</strong>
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
              onClick={(event) => stopLocal(event.currentTarget)}
            >
              {t('workbench.stop')}
            </button>
          )}
          {!local.configured && (
            <p className="cwwb-muted" role="status">
              {t(
                !multi
                  ? 'workbench.localUnconfiguredLegacy'
                  : storedEntry
                    ? 'workbench.localInvalidEntry'
                    : 'workbench.localUnconfigured',
              )}
            </p>
          )}
          {local.configured && localCanStart && (
            <form
              className="cwwb-fields"
              onSubmit={async (event) => {
                event.preventDefault()
                if (pending) return
                const payload = {
                  ...(localToken ? { adminToken: localToken } : {}),
                  background: multi,
                  ...(useModel ? { model: { provider, model: selectedModel } } : {}),
                }
                if (canRestoreFocus(event.currentTarget)) localHeading.current?.focus()
                const response = await run((signal) => api.start(payload, signal, instanceId))
                if (response)
                  setLocalToken((current) => (current === payload.adminToken ? '' : current))
              }}
            >
              {!multi && localTokenFields}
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
              {multi && (
                <details className="cwwb-entry-info">
                  <summary>{t('workbench.localAdminOptions')}</summary>
                  <div className="cwwb-fields">{localTokenFields}</div>
                </details>
              )}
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
                {multi && local.adminUrl && (
                  <LocalAdminTokenButton
                    key={local.adminUrl}
                    readToken={(signal) => api.localAdminToken(local.adminUrl!, signal, instanceId)}
                    disabled={pending}
                    t={t}
                  />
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
                  onClick={(event) => stopLocal(event.currentTarget)}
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
            <h2 ref={remoteHeading} id={remoteTitle} tabIndex={-1}>
              {instanceName(instance, t)}
            </h2>
            <strong>{t(remoteStatusKey(instance))}</strong>
          </div>
          <p className="cwwb-muted">{t('workbench.remoteHelp')}</p>
          {bindingUnavailable ? (
            <p role="alert">{t('workbench.remoteBindingReadFailed')}</p>
          ) : (
            <div
              className="cwwb-remote-controls"
              onFocus={() => {
                remoteControlsHadFocus.current = true
              }}
              onBlur={(event) => {
                if (!event.currentTarget.contains(event.relatedTarget))
                  remoteControlsHadFocus.current = false
              }}
            >
              {remote && (
                <>
                  {remote.nodeId && (
                    <details className="cwwb-entry-info">
                      <summary>{t('workbench.remoteNodeId')}</summary>
                      <code>{remote.nodeId}</code>
                    </details>
                  )}
                  {remote.savedPeer && remote.pairing !== 'paired' && (
                    <p className="cwwb-muted" role="status">
                      {t('workbench.savedPeer')}
                    </p>
                  )}
                  {!remote.savedPeer && remote.pairing === 'idle' && (
                    <p className="cwwb-muted" role="status">
                      {t('workbench.pairingUnverified')}
                    </p>
                  )}
                  {pairStatus(remote.pairing)}
                  <div className="cwwb-actions">
                    <a href={remote.adminUrl} target="_blank" rel="noopener noreferrer">
                      {t('workbench.openAdmin')}
                    </a>
                    {remote.canPair && (
                      <button
                        type="button"
                        disabled={pending || confirmDisconnect}
                        onClick={() => void run((signal) => api.pair('remote', signal, instanceId))}
                      >
                        {t(remote.savedPeer ? 'workbench.pairAgain' : 'workbench.pair')}
                      </button>
                    )}
                    {!confirmDisconnect && (
                      <button
                        ref={disconnectButton}
                        type="button"
                        disabled={pending}
                        onClick={() => {
                          if (connectedOrigin)
                            setDisconnectBinding({ origin: connectedOrigin, nodeId })
                        }}
                      >
                        {t('workbench.removeRemote')}
                      </button>
                    )}
                  </div>
                  {confirmDisconnect && (
                    <div className="cwwb-confirm">
                      <p role="status">
                        {t('workbench.confirmDisconnect', { name: instanceName(instance, t) })}
                      </p>
                      <div className="cwwb-actions">
                        <button
                          ref={cancelDisconnectButton}
                          type="button"
                          disabled={pending}
                          onClick={() => {
                            setFocusAfterAction('disconnect')
                            setDisconnectBinding(undefined)
                          }}
                        >
                          {t('workbench.cancel')}
                        </button>
                        <button
                          className="cwwb-error"
                          type="button"
                          disabled={pending}
                          onClick={async (event) => {
                            if (!confirmDisconnect || !disconnectBinding) return
                            const control = event.currentTarget
                            const response = await run((signal) =>
                              api.removeRemote(
                                signal,
                                instanceId,
                                multi ? disconnectBinding : undefined,
                              ),
                            )
                            if (response) {
                              if (canRestoreFocus(control)) setFocusAfterAction('remoteUrl')
                              setDisconnectBinding(undefined)
                              setRemoteUrl('')
                              setRemoteCredential(undefined)
                            }
                          }}
                        >
                          {t('workbench.confirmDisconnectAction')}
                        </button>
                      </div>
                    </div>
                  )}
                </>
              )}
              <form
                className="cwwb-fields"
                onSubmit={async (event) => {
                  event.preventDefault()
                  if (bindingUnavailable || pending || confirmDisconnect) return
                  const payload = { url: connectedOrigin ?? remoteUrl, adminToken: remoteToken }
                  const response = await run((signal) =>
                    api.saveRemote(payload, signal, instanceId),
                  )
                  if (response) setRemoteCredential(undefined)
                }}
              >
                <label>
                  {t('workbench.remoteUrl')}
                  <input
                    ref={remoteUrlField}
                    type="url"
                    required
                    value={connectedOrigin ?? remoteUrl}
                    readOnly={connectedOrigin !== undefined}
                    disabled={pending || confirmDisconnect}
                    maxLength={1024}
                    placeholder="https://"
                    onChange={(event) => {
                      setRemoteUrl(event.target.value)
                      setRemoteCredential(undefined)
                    }}
                  />
                </label>
                <label>
                  {t('workbench.remoteAdminToken')}
                  <input
                    type="password"
                    autoComplete="new-password"
                    required
                    value={remoteToken}
                    disabled={pending || confirmDisconnect}
                    maxLength={4096}
                    onChange={(event) =>
                      setRemoteCredential({
                        origin: connectedOrigin,
                        nodeId: remote?.nodeId,
                        token: event.target.value,
                      })
                    }
                  />
                </label>
                <button type="submit" disabled={pending || confirmDisconnect}>
                  {t(remote ? 'workbench.updateRemoteToken' : 'workbench.saveRemote')}
                </button>
              </form>
            </div>
          )}
        </>
      )}
      {multi && (
        <div className="cwwb-command">
          <button
            ref={settingsButton}
            type="button"
            aria-expanded={settings}
            onClick={() => {
              setNameDraft(undefined)
              setEntryDraft(undefined)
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
                  if (!canSaveSettings) return
                  const form = event.currentTarget
                  const response = await run((signal) =>
                    api.updateInstance(instance.id, settingsPatch, signal),
                  )
                  if (response) {
                    const document = form.ownerDocument
                    if (
                      form.contains(document.activeElement) ||
                      document.activeElement === document.body
                    )
                      setFocusAfterAction('settings')
                    setSettings(false)
                  }
                }}
              >
                <label>
                  {t('workbench.instanceName')}
                  <input
                    required
                    maxLength={80}
                    value={name}
                    disabled={pending || !canEdit}
                    onChange={(event) => setNameDraft(event.target.value)}
                  />
                </label>
                {instance.kind === 'local' && (
                  <>
                    <label>
                      {t('workbench.entryPoint')}
                      <input
                        value={entryPoint}
                        disabled={pending || !canEdit}
                        onChange={(event) => setEntryDraft(event.target.value)}
                      />
                    </label>
                    <p className="cwwb-muted">{t('workbench.entryHelp')}</p>
                  </>
                )}
                <button type="submit" disabled={!canSaveSettings}>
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
                      ref={cancelRemoveButton}
                      type="button"
                      onClick={() => {
                        setFocusAfterAction('remove')
                        setConfirmRemove(false)
                      }}
                      disabled={pending}
                    >
                      {t('workbench.cancel')}
                    </button>
                    <button
                      className="cwwb-error"
                      type="button"
                      disabled={!canRemove}
                      onClick={(event) => void onRemove(event.currentTarget)}
                    >
                      {t('workbench.confirmRemove')}
                    </button>
                  </div>
                </div>
              ) : (
                <button
                  ref={removeButton}
                  type="button"
                  disabled={!canRemove}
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
.cwwb, .cwwb-card, .cwwb-picker-label, .cwwb-fields, .cwwb-fields label, .cwwb-confirm, .cwwb-command, .cwwb-review {
  grid-template-columns: minmax(0, 1fr);
  min-inline-size: 0;
}
.cwwb { overflow-wrap: anywhere; }
.cwim-page > .cwwb { margin: 0; padding: 0; }
.cwwb-card { display: grid; gap: 12px; border: var(--dsh-hairline-width, .5px) solid var(--dsw-alias-settings-card-stroke, var(--dsw-alias-border-l2)); background: var(--dsw-alias-settings-card-fill, var(--dsw-alias-bg-layer-1)); border-radius: var(--cwi-card-radius); padding: 16px; }
.cwwb-head { column-gap: 16px; }
.cwwb-title { display: grid; gap: 4px; }
.cwwb-picker > .cwwb-row { align-items: end; }
.cwwb-picker > form { border-block-start: var(--dsh-hairline-width, .5px) solid var(--dsw-alias-border-l2); padding-block-start: 12px; }
.cwwb-picker-label { flex: 1 1 220px; display: grid; gap: 6px; }
.cwwb-entry-info { inline-size: 100%; min-inline-size: 0; }
.cwwb-entry-info summary { cursor: pointer; color: var(--dsw-alias-label-secondary); }
.cwwb-entry-info code { display: block; padding-block-start: 6px; }
  .cwwb-remote-controls { display: contents; }
.cwwb-confirm { display: grid; gap: 8px; }
.cwwb-confirm p { margin: 0; }
.cwwb-row { display: flex; flex-wrap: wrap; gap: 8px; justify-content: space-between; align-items: center; }
.cwwb-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; }
.cwwb-row > *, .cwwb-actions > * { min-inline-size: 0; max-inline-size: 100%; }
.cwwb-fields { display: grid; justify-items: start; gap: 10px; }
.cwwb-fields label, label.cwwb-fields { inline-size: min(100%, 460px); display: grid; gap: 6px; }
.cwwb-fields .cwwb-checkbox { display: flex; align-items: center; inline-size: auto; }
.cwwb .cwwb-muted { color: var(--dsw-alias-label-secondary); }
.cwwb a { color: var(--dsw-alias-state-business-primary); text-decoration: underline; }
.cwwb-command, .cwwb-review { display: grid; gap: 8px; justify-items: start; border-top: 1px solid var(--dsw-alias-border-l2); padding-top: 12px; }
.cwwb-command h3 { margin: 0; font-size: 1rem; }
.cwwb-review { width: 100%; min-width: 0; }
.cwwb-review-text { box-sizing: border-box; width: 100%; max-height: 12em; overflow: auto; margin: 0; padding: 10px; white-space: pre-wrap; background: var(--dsw-alias-bg-module-platform); }
.cwwb .cwwb-error { color: var(--dsw-alias-state-error-primary); }
`
