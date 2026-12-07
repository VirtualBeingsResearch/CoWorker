import { useEffect, useId, useMemo, useRef, useState } from 'react'
import {
  record,
  reviewedOperations,
  WORKBENCH_ERROR_CODES,
  WorkbenchError,
  type ModelSelection,
  type PairState,
  type WorkbenchModelOptions,
  type WorkbenchStatus,
} from '../../host/workbench/contracts.js'

type Call = (method: string, payload: unknown, signal: AbortSignal) => Promise<unknown>
type Translate = (key: string, params?: Record<string, string | number>) => string
const states = ['stopped', 'starting', 'running', 'stopping', 'failed'] as const

function pairing(value: unknown): value is PairState {
  return (
    value === 'idle' || value === 'paired' || WORKBENCH_ERROR_CODES.some((code) => code === value)
  )
}

function model(value: unknown): value is ModelSelection {
  return record(value) && typeof value.provider === 'string' && typeof value.model === 'string'
}

function adminLink(value: unknown, local: boolean): value is string {
  if (typeof value !== 'string') return false
  try {
    const url = new URL(value)
    return (
      url.pathname === '/admin' &&
      !url.search &&
      !url.hash &&
      !url.username &&
      !url.password &&
      (local ? url.protocol === 'http:' && url.hostname === '127.0.0.1' : url.protocol === 'https:')
    )
  } catch {
    return false
  }
}

function commandBridge(value: unknown) {
  return (
    record(value) &&
    typeof value.active === 'boolean' &&
    Array.isArray(value.reviews) &&
    value.reviews.length <= 8 &&
    value.reviews.every(
      (review: unknown) =>
        record(review) &&
        typeof review.id === 'string' &&
        reviewedOperations.some((operation) => operation === review.operation) &&
        typeof review.ownerAccepted === 'boolean' &&
        typeof review.peerAccepted === 'boolean' &&
        typeof review.expiresAt === 'number' &&
        Number.isSafeInteger(review.expiresAt) &&
        review.expiresAt > 0 &&
        review.expiresAt <= 8.64e15 &&
        (review.sessionId === undefined || typeof review.sessionId === 'string') &&
        (review.prompt === undefined ||
          (typeof review.prompt === 'string' && review.prompt.length <= 8000)) &&
        (review.messages === undefined ||
          (Array.isArray(review.messages) &&
            review.messages.length <= 12 &&
            review.messages.every(
              (message: unknown) =>
                record(message) &&
                (message.role === 'user' || message.role === 'assistant') &&
                typeof message.text === 'string' &&
                message.text.length <= 2000,
            ))),
    )
  )
}

function status(value: unknown): value is WorkbenchStatus {
  if (!record(value) || !record(value.local) || typeof value.llmAvailable !== 'boolean')
    return false
  const local = value.local
  if (
    typeof local.configured !== 'boolean' ||
    !states.some((state) => state === local.state) ||
    !pairing(local.pairing) ||
    (local.model !== undefined && !model(local.model)) ||
    (local.adminUrl !== undefined && !adminLink(local.adminUrl, true)) ||
    (local.commandBridge !== undefined && !commandBridge(local.commandBridge))
  )
    return false
  return (
    value.remote === undefined ||
    (record(value.remote) &&
      adminLink(value.remote.adminUrl, false) &&
      typeof value.remote.canPair === 'boolean' &&
      pairing(value.remote.pairing))
  )
}

function options(value: unknown): value is WorkbenchModelOptions {
  const isCatalog = (list: unknown) =>
    Array.isArray(list) &&
    list.every(
      (item: unknown) =>
        record(item) && typeof item.id === 'string' && typeof item.name === 'string',
    )
  return record(value) && isCatalog(value.providers) && isCatalog(value.models)
}

export function createWorkbenchApi(call: Call) {
  const action = async (
    method: string,
    payload: unknown,
    signal: AbortSignal,
  ): Promise<WorkbenchStatus> => {
    const response = await call(`workbench.${method}`, payload, signal)
    if (!status(response)) throw new WorkbenchError('unavailable')
    return response
  }
  return {
    status: (signal: AbortSignal) => action('status', {}, signal),
    async reviewCount(signal: AbortSignal): Promise<number> {
      const count = await call('workbench.reviewCount', {}, signal)
      if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0 || count > 8)
        throw new WorkbenchError('unavailable')
      return count
    },
    start: (payload: { adminToken: string; model?: ModelSelection }, signal: AbortSignal) =>
      action('start', payload, signal),
    stop: (signal: AbortSignal) => action('stop', {}, signal),
    enableCommands: (signal: AbortSignal) => action('enableCommands', {}, signal),
    disableCommands: (signal: AbortSignal) => action('disableCommands', {}, signal),
    reviewCommand: (id: string, decision: 'accept' | 'decline', signal: AbortSignal) =>
      action('reviewCommand', { id, decision }, signal),
    saveRemote: (payload: { url: string; adminToken: string }, signal: AbortSignal) =>
      action('saveRemote', payload, signal),
    removeRemote: (signal: AbortSignal) => action('removeRemote', {}, signal),
    pair: (target: 'local' | 'remote', signal: AbortSignal) => action('pair', { target }, signal),
    async models(provider: string, signal: AbortSignal): Promise<WorkbenchModelOptions> {
      const response = await call('workbench.models', provider ? { provider } : {}, signal)
      if (!options(response)) throw new WorkbenchError('model_unavailable')
      return response
    },
  }
}

function errorKey(error: unknown): string {
  const code = (error instanceof Error || record(error)) && 'code' in error ? error.code : undefined
  return `workbench.error.${WORKBENCH_ERROR_CODES.find((known) => known === code) ?? 'unavailable'}`
}

export function WorkbenchPanel({
  api,
  t,
  locale,
}: {
  api: ReturnType<typeof createWorkbenchApi>
  t: Translate
  locale: string
}) {
  const title = useId()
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
  const [data, setData] = useState<WorkbenchStatus>()
  const [pending, setPending] = useState(false)
  const active = useRef(false)
  const actionRevision = useRef(0)
  const scope = useRef<AbortController>()
  const [failure, setFailure] = useState<string>()
  const [modelError, setModelError] = useState<string>()
  const [localToken, setLocalToken] = useState('')
  const [useModel, setUseModel] = useState(false)
  const [provider, setProvider] = useState('')
  const [selectedModel, setModel] = useState('')
  const [catalog, setCatalog] = useState<WorkbenchModelOptions>({ providers: [], models: [] })
  const [remoteUrl, setRemoteUrl] = useState('')
  const [remoteToken, setRemoteToken] = useState('')
  useEffect(() => {
    const controller = new AbortController()
    scope.current = controller
    void api
      .status(controller.signal)
      .then((response) => {
        if (!controller.signal.aborted) setData(response)
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) setFailure(errorKey(error))
      })
    return () => {
      controller.abort()
      scope.current = undefined
    }
  }, [api])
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
  async function run(action: (signal: AbortSignal) => Promise<WorkbenchStatus>) {
    const signal = scope.current?.signal
    if (!signal || active.current) return
    active.current = true
    actionRevision.current++
    setPending(true)
    setFailure(undefined)
    try {
      const response = await action(signal)
      if (!signal.aborted) setData(response)
    } catch (error) {
      if (!signal.aborted) {
        setFailure(errorKey(error))
        // Actions can change server state before a later step fails.
        await api
          .status(signal)
          .then((response) => {
            if (!signal.aborted) setData(response)
          })
          .catch(() => undefined)
      }
    } finally {
      active.current = false
      if (!signal.aborted) setPending(false)
    }
  }
  const commandActive = data?.local.commandBridge?.active === true
  useEffect(() => {
    if (!commandActive) return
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
  }, [api, commandActive])
  const local = data?.local
  const remote = data?.remote
  const localReady = local?.state === 'running'
  const localCanStart = local?.state === 'stopped' || local?.state === 'failed'
  function pairStatus(value: PairState) {
    if (value === 'idle') return null
    return (
      <p className="cwwb-muted" role="status">
        {t(value === 'paired' ? 'workbench.paired' : `workbench.error.${value}`)}
      </p>
    )
  }
  return (
    <section className="cwwb" aria-labelledby={title}>
      <style>{styles}</style>
      <header className="cwwb-row cwwb-head">
        <h1 id={title}>{t('workbench.title')}</h1>
        {data?.local.commandBridge?.reviews.some((review) => !review.ownerAccepted) && (
          <button type="button" onClick={() => reviewHeading.current?.focus()}>
            {t('workbench.commands.jumpToReviews')}
          </button>
        )}
        <button type="button" onClick={() => void run(api.status)} disabled={pending}>
          {t('workbench.refresh')}
        </button>
      </header>
      {pending && <p role="status">{t('workbench.working')}</p>}
      {failure && (
        <p role="alert" className="cwwb-error">
          {t(failure)}
        </p>
      )}
      {!data && !failure && <p role="status">{t('workbench.loading')}</p>}
      {local && (
        <section className="cwwb-card" aria-labelledby={localTitle}>
          <div className="cwwb-row">
            <h2 id={localTitle}>{t('workbench.local')}</h2>
            <strong>{t(`workbench.state.${local.state}`)}</strong>
          </div>
          {!local.configured && <p className="cwwb-muted">{t('workbench.localUnconfigured')}</p>}
          {local.configured && localCanStart && (
            <form
              className="cwwb-fields"
              onSubmit={(event) => {
                event.preventDefault()
                const payload = {
                  adminToken: localToken,
                  ...(useModel ? { model: { provider, model: selectedModel } } : {}),
                }
                setLocalToken('')
                void run((signal) => api.start(payload, signal))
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
              {data.llmAvailable && (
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
                  onClick={() => void run((signal) => api.pair('local', signal))}
                >
                  {t('workbench.pair')}
                </button>
                <button type="button" disabled={pending} onClick={() => void run(api.stop)}>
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
                      void run(commandActive ? api.disableCommands : api.enableCommands)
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
                            void run((signal) => api.reviewCommand(review.id, 'accept', signal))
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
                            void run((signal) => api.reviewCommand(review.id, 'decline', signal))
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
        </section>
      )}
      {data && (
        <section className="cwwb-card" aria-labelledby={remoteTitle}>
          <h2 id={remoteTitle}>{t('workbench.remote')}</h2>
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
                    onClick={() => void run((signal) => api.pair('remote', signal))}
                  >
                    {t('workbench.pair')}
                  </button>
                )}
                <button type="button" disabled={pending} onClick={() => void run(api.removeRemote)}>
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
              void run((signal) => api.saveRemote(payload, signal))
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
        </section>
      )}
    </section>
  )
}

const styles = `
.cwwb { color: var(--dsw-alias-label-primary); display: grid; gap: 14px; max-width: 920px; margin-inline: auto; box-sizing: border-box; padding: 18px; overflow-wrap: anywhere; }
.cwwb h1, .cwwb h2, .cwwb p { margin: 0; }
.cwwb h1 { font-size: 1.25rem; }
.cwwb h2 { font-size: 1.05rem; }
.cwwb-card { display: grid; gap: 12px; border: 1px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-layer-1); border-radius: 12px; padding: 16px; }
.cwwb-row { display: flex; flex-wrap: wrap; gap: 8px; justify-content: space-between; align-items: center; }
.cwwb-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; }
.cwwb-fields { display: grid; justify-items: start; gap: 10px; }
.cwwb-fields label { width: min(100%, 460px); display: grid; gap: 6px; }
.cwwb-fields .cwwb-checkbox { display: flex; align-items: center; width: auto; }
.cwwb button, .cwwb input:not([type=checkbox]), .cwwb select { font: inherit; color: inherit; background: var(--dsw-alias-bg-layer-1); border: 1px solid var(--dsw-alias-border-l3); border-radius: 8px; padding: 7px 10px; min-width: 0; }
.cwwb button { cursor: pointer; }
.cwwb button:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); }
.cwwb button:disabled { opacity: .55; cursor: default; }
.cwwb :focus-visible { outline: 2px solid var(--dsw-alias-state-business-primary); outline-offset: 2px; }
.cwwb .cwwb-muted { color: var(--dsw-alias-label-secondary); }
.cwwb a { color: var(--dsw-alias-state-business-primary); text-decoration: underline; }
.cwwb-command, .cwwb-review { display: grid; gap: 8px; justify-items: start; border-top: 1px solid var(--dsw-alias-border-l2); padding-top: 12px; }
.cwwb-command h3 { margin: 0; font-size: 1rem; }
.cwwb-review { width: 100%; min-width: 0; }
.cwwb-review-text { box-sizing: border-box; width: 100%; max-height: 12em; overflow: auto; margin: 0; padding: 10px; white-space: pre-wrap; background: var(--dsw-alias-bg-module-platform); }
.cwwb .cwwb-error { color: var(--dsw-alias-state-error-primary); }
`
