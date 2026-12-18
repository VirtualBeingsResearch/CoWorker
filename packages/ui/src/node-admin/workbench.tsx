import { adminClass } from './classes.js'
import {
  ConfirmDialog,
  DangerZone,
  PageHeader,
  SettingsRow,
  SettingsSection,
  StickyActionBar,
} from '../patterns/index.js'
import { Button, EmptyState, LoadingState, Checkbox, Input, Select } from '../primitives/index.js'
import {
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FocusEvent,
} from 'react'
import {
  instanceSettingsPatch,
  reconcileRemoteCredential,
  record,
  WORKBENCH_ERROR_CODES,
  type LocalStatus,
  type PairState,
  type RemoteCredentialDraft,
  type StatusReaderFactory,
  type WorkbenchAdminApi,
  type WorkbenchInstanceStatus,
  type WorkbenchModelOptions,
  type WorkbenchStatus,
} from './workbenchModel.js'

type Translate = (key: string, params?: Record<string, string | number>) => string

function errorKey(error: unknown): string {
  const code = (error instanceof Error || record(error)) && 'code' in error ? error.code : undefined
  return `workbench.error.${WORKBENCH_ERROR_CODES.find((known) => known === code) ?? 'unavailable'}`
}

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
  const active = document.activeElement
  return Boolean(
    active &&
    (control.contains(active) || active === document.body || active === control.closest('dialog')),
  )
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

export interface WorkbenchPanelProps {
  api: WorkbenchAdminApi
  t: Translate
  locale: string
  createReader: StatusReaderFactory
}

export function WorkbenchPanel({ api, t, locale, createReader }: WorkbenchPanelProps) {
  const title = useId()
  const [data, setData] = useState<WorkbenchStatus>()
  const [selectedId, setSelectedId] = useState('local-default')
  const selectionRevision = useRef(0)
  const [pending, setPending] = useState<ReadonlyMap<ActionTarget, true>>(new Map())
  const [failures, setFailures] = useState<ReadonlyMap<ActionTarget, string>>(new Map())
  const [statusFailure, setStatusFailure] = useState<string>()
  const [refreshing, setRefreshing] = useState(false)
  const scope = useRef<PanelScope | undefined>(undefined)
  const instanceSelect = useRef<HTMLInputElement>(null)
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
      refresh: createReader(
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
    <section className={adminClass('admin-surface cwim-page cwwb')} aria-labelledby={title}>
      <PageHeader
        titleId={title}
        title={t('workbench.title')}
        description={t('workbench.description')}
        actions={
          <div className={adminClass('cwwb-actions')}>
            {reviewCount > 0 && (
              <Button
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
              </Button>
            )}
            <Button onClick={() => void refresh()} disabled={refreshing}>
              {t('workbench.refresh')}
            </Button>
          </div>
        }
      />
      {refreshing && <p role="status">{t('workbench.working')}</p>}
      {statusFailure && (
        <p role="alert" className={adminClass('cwwb-error')}>
          {t(statusFailure)}
        </p>
      )}
      {!data && !statusFailure && <LoadingState message={t('workbench.loading')} />}
      {data && (
        <SettingsSection as="div" className={adminClass('cwwb-card cwwb-picker')}>
          <div className={adminClass('cwwb-row')}>
            <SettingsRow
              className={adminClass('cwwb-picker-label')}
              label={t('workbench.instances')}
            >
              <Select
                triggerRef={instanceSelect}
                value={selected?.id ?? ''}
                aria-label={t('workbench.chooseInstance')}
                onChange={(nextValue) => select(nextValue)}
                disabled={instances.length === 0}
                options={[
                  ...(instances.length === 0
                    ? [{ value: '', label: t('workbench.chooseInstance') }]
                    : []),
                  ...instances.map((instance) => {
                    const count = pendingReviews(instance)
                    const state =
                      instance.kind === 'local'
                        ? t(`workbench.state.${instance.local.state}`)
                        : t(remoteStatusKey(instance))
                    return {
                      value: instance.id,
                      label: [
                        instanceName(instance, t),
                        t(`workbench.kind.${instance.kind}`),
                        state,
                        count > 0 ? t('workbench.instanceReviewCount', { count }) : undefined,
                        pending.has(instance.id)
                          ? t('workbench.working')
                          : failures.has(instance.id)
                            ? t('workbench.instanceActionFailed')
                            : undefined,
                      ]
                        .filter(Boolean)
                        .join(' · '),
                    }
                  }),
                ]}
              />
            </SettingsRow>
            {data.instances !== undefined && (
              <Button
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
              </Button>
            )}
          </div>
          {instances.length === 0 && <EmptyState message={t('workbench.noInstances')} />}
          {addPending && <p role="status">{t('workbench.working')}</p>}
          {addFailure && (
            <p role="alert" className={adminClass('cwwb-error')}>
              {t(addFailure)}
            </p>
          )}
          {adding && data.instances !== undefined && (
            <form
              className={adminClass('cwwb-fields')}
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
                <Select
                  value={newKind}
                  disabled={addPending}
                  onChange={(nextValue) => setNewKind(nextValue === 'remote' ? 'remote' : 'local')}
                  options={[
                    { value: 'local', label: t('workbench.kind.local') },
                    { value: 'remote', label: t('workbench.kind.remote') },
                  ]}
                />
              </label>
              <label>
                {t('workbench.instanceName')}
                <Input
                  ref={addName}
                  required
                  maxLength={80}
                  value={newName}
                  disabled={addPending}
                  onChange={(event) => setNewName(event.target.value)}
                />
              </label>
              <Button type="submit" variant="primary" disabled={addPending || !newName.trim()}>
                {t('workbench.addInstance')}
              </Button>
            </form>
          )}
        </SettingsSection>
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
  const copying = useRef<AbortController | undefined>(undefined)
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
      <Button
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
      </Button>
      {feedback && <span role="status">{t(`workbench.adminToken.${feedback}`)}</span>}
      {manualToken && (
        <SettingsRow
          className={adminClass('cwwb-fields')}
          label={t('workbench.adminToken.copyManually')}
        >
          <Input
            readOnly
            autoComplete="off"
            value={manualToken}
            onFocus={(event) => event.currentTarget.select()}
          />
        </SettingsRow>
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
  api: WorkbenchAdminApi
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
  const [removeRequested, setRemoveRequested] = useState(false)
  const [disconnectBinding, setDisconnectBinding] = useState<{
    origin: string
    nodeId: string | null
  }>()
  const local: LocalStatus | undefined = instance.kind === 'local' ? instance.local : undefined
  const remote = instance.kind === 'remote' ? instance.remote : undefined
  const bindingUnavailable = instance.kind === 'remote' && instance.bindingUnavailable === true
  const connectedOrigin = remote ? new URL(remote.adminUrl).origin : undefined
  const nodeId = remote?.nodeId ?? null
  const confirmRemove = removeRequested && !bindingUnavailable
  const confirmDisconnect =
    !bindingUnavailable &&
    disconnectBinding !== undefined &&
    disconnectBinding.origin === connectedOrigin &&
    disconnectBinding.nodeId === nodeId

  // Invalidate the requests before committing so they cannot reopen when the binding returns.
  if (removeRequested && !confirmRemove) setRemoveRequested(false)
  if (disconnectBinding && !confirmDisconnect) setDisconnectBinding(undefined)

  const activeRemoteCredential = reconcileRemoteCredential(remoteCredential, {
    unavailable: bindingUnavailable,
    origin: connectedOrigin,
    nodeId: remote?.nodeId,
  })
  if (remoteCredential !== activeRemoteCredential) setRemoteCredential(activeRemoteCredential)
  const remoteToken = bindingUnavailable ? '' : (activeRemoteCredential?.token ?? '')

  const [focusAfterAction, setFocusAfterAction] = useState<
    'settings' | 'remove' | 'disconnect' | 'remoteUrl'
  >()
  const settingsButton = useRef<HTMLButtonElement>(null)
  const removeButton = useRef<HTMLButtonElement>(null)
  const disconnectButton = useRef<HTMLButtonElement>(null)
  const remoteUrlField = useRef<HTMLInputElement>(null)
  const remoteHeading = useRef<HTMLHeadingElement>(null)
  const bindingFocus = useRef<HTMLElement | undefined>(undefined)

  function forgetBindingFocus(event: FocusEvent<HTMLElement>) {
    if (event.target === bindingFocus.current && event.relatedTarget) {
      bindingFocus.current = undefined
    }
  }

  useLayoutEffect(() => {
    if (!bindingUnavailable) return
    const previous = bindingFocus.current
    bindingFocus.current = undefined
    const heading = remoteHeading.current
    if (!heading || !previous) return
    const document = heading.ownerDocument
    const active = document.activeElement
    // Native dialog teardown may leave focus on body or on the disabled remove trigger.
    if (
      active === removeButton.current ||
      (active === document.body && (!previous.isConnected || previous === removeButton.current))
    ) {
      heading.focus()
    }
  }, [bindingUnavailable])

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
      <p className={adminClass('cwwb-muted')} role="status">
        {t(value === 'paired' ? 'workbench.paired' : `workbench.error.${value}`)}
      </p>
    )
  }
  const localTokenFields = (
    <>
      <SettingsRow label={t('workbench.localAdminToken')}>
        <Input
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
      </SettingsRow>
      <p className={adminClass('cwwb-muted')}>
        {t(multi ? 'workbench.localAdminHelp' : 'workbench.localAdminLegacyHelp')}
      </p>
    </>
  )
  const feedback = (
    <>
      {pending && <p role="status">{t('workbench.working')}</p>}
      {failure && (
        <p role="alert" className={adminClass('cwwb-error')}>
          {t(failure)}
        </p>
      )}
    </>
  )
  return (
    <SettingsSection aria-labelledby={local ? localTitle : remoteTitle}>
      {!confirmDisconnect && !confirmRemove && feedback}
      {local && (
        <>
          <div className={adminClass('cwwb-row')}>
            <h2 ref={localHeading} id={localTitle} tabIndex={-1}>
              {instanceName(instance, t)}
            </h2>
            <strong role="status">{t(`workbench.state.${local.state}`)}</strong>
          </div>
          {local.failure && (
            <p role="alert" className={adminClass('cwwb-error')}>
              {t(`workbench.error.${local.failure}`)}
            </p>
          )}
          {local.state === 'starting' && (
            <Button
              type="button"
              disabled={pending}
              onClick={(event) => stopLocal(event.currentTarget)}
            >
              {t('workbench.stop')}
            </Button>
          )}
          {!local.configured && (
            <p className={adminClass('cwwb-muted')} role="status">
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
              className={adminClass('cwwb-fields')}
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
                <label className={adminClass('cwwb-checkbox')}>
                  <Checkbox
                    checked={useModel}
                    onChange={(event) => setUseModel(event.target.checked)}
                  />
                  {t('workbench.useModel')}
                </label>
              )}
              {useModel && (
                <>
                  <SettingsRow label={t('workbench.provider')}>
                    <Select
                      required
                      value={provider}
                      onChange={(nextValue) => {
                        setProvider(nextValue)
                        setModel('')
                        setCatalog((prior) => ({ ...prior, models: [] }))
                      }}
                      options={[
                        { value: '', label: t('workbench.chooseProvider') },
                        ...catalog.providers.map((item) => ({ value: item.id, label: item.name })),
                      ]}
                    />
                  </SettingsRow>
                  <SettingsRow label={t('workbench.model')}>
                    <Select
                      required
                      value={selectedModel}
                      onChange={(nextValue) => setModel(nextValue)}
                      options={[
                        { value: '', label: t('workbench.chooseModel') },
                        ...catalog.models.map((item) => ({ value: item.id, label: item.name })),
                      ]}
                    />
                  </SettingsRow>
                  {modelError && (
                    <p role="alert" className={adminClass('cwwb-error')}>
                      {t(modelError)}
                    </p>
                  )}
                </>
              )}
              <Button
                variant="primary"
                type="submit"
                disabled={pending || (useModel && (!provider || !selectedModel))}
              >
                {t('workbench.start')}
              </Button>
              {multi && (
                <details className={adminClass('cwwb-entry-info')}>
                  <summary>{t('workbench.localAdminOptions')}</summary>
                  <div className={adminClass('cwwb-fields')}>{localTokenFields}</div>
                </details>
              )}
            </form>
          )}
          {localReady && (
            <>
              {local.model && (
                <p className={adminClass('cwwb-muted')}>
                  {t('workbench.model')} {local.model.provider}/{local.model.model}
                </p>
              )}
              {pairStatus(local.pairing)}
              <div className={adminClass('cwwb-actions')}>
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
                <Button
                  type="button"
                  disabled={pending}
                  onClick={() => void run((signal) => api.pair('local', signal, instanceId))}
                >
                  {t('workbench.pair')}
                </Button>
                <Button
                  type="button"
                  disabled={pending}
                  onClick={(event) => stopLocal(event.currentTarget)}
                >
                  {t('workbench.stop')}
                </Button>
              </div>
              {local.commandBridge && (
                <div className={adminClass('cwwb-command')}>
                  <h3 ref={reviewHeading} tabIndex={-1}>
                    {t('workbench.commands.title')}
                  </h3>
                  <p className={adminClass('cwwb-muted')}>{t('workbench.commands.help')}</p>
                  <Button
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
                  </Button>
                  {commandActive && local.commandBridge.reviews.length === 0 && (
                    <p className={adminClass('cwwb-muted')} role="status">
                      {t('workbench.commands.empty')}
                    </p>
                  )}
                  {local.commandBridge.reviews.map((review) => (
                    <div className={adminClass('cwwb-review')} key={review.id}>
                      <strong>{t(`workbench.commands.${review.operation}`)}</strong>
                      <time
                        className={adminClass('cwwb-muted')}
                        dateTime={new Date(review.expiresAt).toISOString()}
                      >
                        {t('workbench.commands.expiresAt', {
                          time: expiryFormat.format(review.expiresAt),
                        })}
                      </time>
                      {review.sessionId && <code>{review.sessionId}</code>}
                      {review.prompt && (
                        <pre className={adminClass('cwwb-review-text')} tabIndex={0}>
                          {review.prompt}
                        </pre>
                      )}
                      {review.messages && (
                        <pre className={adminClass('cwwb-review-text')} tabIndex={0}>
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
                      <p className={adminClass('cwwb-muted')} role="status">
                        {t(
                          review.peerAccepted
                            ? 'workbench.commands.peerAccepted'
                            : 'workbench.commands.peerPending',
                        )}
                      </p>
                      <div className={adminClass('cwwb-actions')}>
                        <Button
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
                        </Button>
                        <Button
                          type="button"
                          disabled={pending}
                          onClick={() =>
                            void run((signal) =>
                              api.reviewCommand(review.id, 'decline', signal, instanceId),
                            )
                          }
                        >
                          {t('workbench.commands.decline')}
                        </Button>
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
          <div className={adminClass('cwwb-row')}>
            <h2 ref={remoteHeading} id={remoteTitle} tabIndex={-1}>
              {instanceName(instance, t)}
            </h2>
            <strong>{t(remoteStatusKey(instance))}</strong>
          </div>
          <p className={adminClass('cwwb-muted')}>{t('workbench.remoteHelp')}</p>
          {bindingUnavailable ? (
            <p role="alert">{t('workbench.remoteBindingReadFailed')}</p>
          ) : (
            <div
              className={adminClass('cwwb-remote-controls')}
              onFocus={(event) => {
                bindingFocus.current = event.target
              }}
              onBlur={forgetBindingFocus}
            >
              {remote && (
                <>
                  {remote.nodeId && (
                    <details className={adminClass('cwwb-entry-info')}>
                      <summary>{t('workbench.remoteNodeId')}</summary>
                      <code>{remote.nodeId}</code>
                    </details>
                  )}
                  {remote.savedPeer && remote.pairing !== 'paired' && (
                    <p className={adminClass('cwwb-muted')} role="status">
                      {t('workbench.savedPeer')}
                    </p>
                  )}
                  {!remote.savedPeer && remote.pairing === 'idle' && (
                    <p className={adminClass('cwwb-muted')} role="status">
                      {t('workbench.pairingUnverified')}
                    </p>
                  )}
                  {pairStatus(remote.pairing)}
                  <div className={adminClass('cwwb-actions')}>
                    <a href={remote.adminUrl} target="_blank" rel="noopener noreferrer">
                      {t('workbench.openAdmin')}
                    </a>
                    {remote.canPair && (
                      <Button
                        type="button"
                        disabled={pending || confirmDisconnect}
                        onClick={() => void run((signal) => api.pair('remote', signal, instanceId))}
                      >
                        {t(remote.savedPeer ? 'workbench.pairAgain' : 'workbench.pair')}
                      </Button>
                    )}
                    {!confirmDisconnect && (
                      <Button
                        ref={disconnectButton}
                        type="button"
                        disabled={pending}
                        onClick={() => {
                          if (connectedOrigin)
                            setDisconnectBinding({ origin: connectedOrigin, nodeId })
                        }}
                      >
                        {t('workbench.removeRemote')}
                      </Button>
                    )}
                  </div>
                  {confirmDisconnect && (
                    <ConfirmDialog
                      title={t('workbench.confirmDisconnect', { name: instanceName(instance, t) })}
                      confirmLabel={t('workbench.confirmDisconnectAction')}
                      cancelLabel={t('workbench.cancel')}
                      busy={pending}
                      onDismiss={() => {
                        setFocusAfterAction('disconnect')
                        setDisconnectBinding(undefined)
                      }}
                      onConfirm={async (event) => {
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
                      {feedback}
                    </ConfirmDialog>
                  )}
                </>
              )}
              <form
                className={adminClass('cwwb-fields')}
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
                <SettingsRow label={t('workbench.remoteUrl')}>
                  <Input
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
                </SettingsRow>
                <SettingsRow label={t('workbench.remoteAdminToken')}>
                  <Input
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
                </SettingsRow>
                <StickyActionBar
                  sticky={false}
                  save={{
                    type: 'submit',
                    disabled: pending || confirmDisconnect,
                    children: t(remote ? 'workbench.updateRemoteToken' : 'workbench.saveRemote'),
                  }}
                />
              </form>
            </div>
          )}
        </>
      )}
      {multi && (
        <div
          className={adminClass('cwwb-command')}
          onFocus={(event: FocusEvent<HTMLElement>) => {
            if (
              instance.kind === 'remote' &&
              (event.target === removeButton.current ||
                event.target.closest(`.${adminClass('cwwb-remove-dialog')}`))
            ) {
              bindingFocus.current = event.target
            }
          }}
          onBlur={forgetBindingFocus}
        >
          <Button
            ref={settingsButton}
            type="button"
            aria-expanded={settings}
            onClick={() => {
              setNameDraft(undefined)
              setEntryDraft(undefined)
              setRemoveRequested(false)
              setSettings(!settings)
            }}
            disabled={pending}
          >
            {t('workbench.instanceSettings')}
          </Button>
          {local?.resolvedEntryPoint && (
            <details className={adminClass('cwwb-entry-info')}>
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
                className={adminClass('cwwb-fields')}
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
                <SettingsRow label={t('workbench.instanceName')}>
                  <Input
                    required
                    maxLength={80}
                    value={name}
                    disabled={pending || !canEdit}
                    onChange={(event) => setNameDraft(event.target.value)}
                  />
                </SettingsRow>
                {instance.kind === 'local' && (
                  <>
                    <SettingsRow label={t('workbench.entryPoint')}>
                      <Input
                        value={entryPoint}
                        disabled={pending || !canEdit}
                        onChange={(event) => setEntryDraft(event.target.value)}
                      />
                    </SettingsRow>
                    <p className={adminClass('cwwb-muted')}>{t('workbench.entryHelp')}</p>
                  </>
                )}
                <StickyActionBar
                  sticky={false}
                  save={{
                    type: 'submit',
                    disabled: !canSaveSettings,
                    children: t('workbench.saveSettings'),
                  }}
                />
              </form>
              <DangerZone title={t('workbench.dangerZone')}>
                <Button
                  ref={removeButton}
                  variant="danger"
                  disabled={!canRemove}
                  onClick={() => setRemoveRequested(true)}
                >
                  {t('workbench.removeInstance')}
                </Button>
                {confirmRemove && (
                  <ConfirmDialog
                    className={adminClass('cwwb-remove-dialog')}
                    title={t(
                      instance.kind === 'local'
                        ? 'workbench.confirmRemoveLocal'
                        : 'workbench.confirmRemoveRemote',
                      { name: instanceName(instance, t) },
                    )}
                    busy={pending}
                    confirmDisabled={!canRemove}
                    confirmLabel={t('workbench.confirmRemove')}
                    cancelLabel={t('workbench.cancel')}
                    onDismiss={() => {
                      setFocusAfterAction('remove')
                      setRemoveRequested(false)
                    }}
                    onConfirm={(event) => void onRemove(event.currentTarget)}
                  >
                    {feedback}
                  </ConfirmDialog>
                )}
              </DangerZone>
            </>
          )}
        </div>
      )}
    </SettingsSection>
  )
}
