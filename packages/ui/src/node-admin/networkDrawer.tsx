import { useCallback, useEffect, useId, useState, type FormEvent } from 'react'
import { Drawer, NoticeBanner } from '../patterns/index.js'
import {
  Button,
  Chip,
  Field,
  Input,
  LoadingState,
  SegmentedControl,
  Tag,
  useToast,
} from '../primitives/index.js'
import css from './networkDrawer.module.css'
import type {
  ErrorCode,
  HumanImIdentity,
  HumanInboundMode,
  HumanNetworkConfig,
  HumanReachabilityScope,
  HumanSelfProbeResult,
  ImAdminApi,
  Translate,
} from './model.js'
import { errorCode, useOwnedSignal } from './model.js'

export function localReachabilityScope(local: HumanImIdentity): HumanReachabilityScope {
  if (local.scope) return local.scope
  if (!local.endpoint) return 'outbound_only'
  return local.endpoint.startsWith('https://') ? 'direct_https' : 'loopback_only'
}

export function LocalReachabilityBadge({ local, t }: { local: HumanImIdentity; t: Translate }) {
  const scope = localReachabilityScope(local)
  return (
    <span className={css.reachability} data-network-reachability="">
      <Tag shape="pill" dot tone={scope === 'direct_https' ? 'accent' : 'neutral'}>
        {t(
          scope === 'direct_https'
            ? 'peers.network.scopeDirect'
            : scope === 'outbound_only'
              ? 'peers.network.scopeOutbound'
              : 'peers.network.scopeLoopback',
        )}
      </Tag>
    </span>
  )
}

export function LocalNetworkDrawer({
  local,
  api,
  t,
  onIdentityUpdated,
  onDismiss,
}: {
  local: HumanImIdentity
  api: ImAdminApi
  t: Translate
  onIdentityUpdated?: (identity: HumanImIdentity) => void
  onDismiss: () => void
}) {
  const formId = useId()
  const scope = useOwnedSignal()
  const notify = useToast()
  const [loading, setLoading] = useState(true)
  const [supported, setSupported] = useState(true)
  const [saving, setSaving] = useState(false)
  const [config, setConfig] = useState<HumanNetworkConfig>()
  const [mode, setMode] = useState<HumanInboundMode>(local.inboundMode ?? 'auto')
  const [endpoint, setEndpoint] = useState(local.publicEndpoint ?? '')
  const [port, setPort] = useState(local.listenPort ? String(local.listenPort) : '')
  const [networkError, setNetworkError] = useState<ErrorCode>()
  const [probing, setProbing] = useState(false)
  const [probeResult, setProbeResult] = useState<HumanSelfProbeResult>()

  const loadConfig = useCallback(async () => {
    const signal = scope.current?.signal
    if (!signal) return
    setLoading(true)
    setNetworkError(undefined)
    try {
      const cfg = await api.invoke<HumanNetworkConfig>(
        'network.get',
        { detectCandidates: true },
        signal,
      )
      if (!signal.aborted && cfg && typeof cfg === 'object') {
        setConfig(cfg)
        setMode(cfg.mode)
        setEndpoint(cfg.publicEndpoint ?? '')
        setPort(String(cfg.listenPort))
        setSupported(true)
      }
    } catch {
      if (!signal.aborted) setSupported(false)
    } finally {
      if (!signal.aborted) setLoading(false)
    }
  }, [api, scope])

  useEffect(() => {
    void loadConfig()
  }, [loadConfig])

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const signal = scope.current?.signal
    if (!signal || saving) return
    setSaving(true)
    setNetworkError(undefined)
    try {
      const patch: Record<string, unknown> = { mode }
      if (!config?.managedByEnv?.endpoint) {
        patch.publicEndpoint = mode === 'outbound_only' ? null : endpoint.trim() || null
      }
      if (!config?.managedByEnv?.port && port.trim()) {
        const parsedPort = Number(port.trim())
        if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65_535) {
          setNetworkError('invalid_request')
          setSaving(false)
          return
        }
        if (parsedPort !== config?.listenPort) {
          patch.port = parsedPort
        }
      }
      const updated = await api.invoke<{ config: HumanNetworkConfig; identity: HumanImIdentity }>(
        'network.update',
        patch,
        signal,
      )
      if (!signal.aborted) {
        setConfig((current) => ({
          ...updated.config,
          candidates: current?.candidates ?? updated.config.candidates,
        }))
        setMode(updated.config.mode)
        setEndpoint(updated.config.publicEndpoint ?? '')
        setPort(String(updated.config.listenPort))
        onIdentityUpdated?.(updated.identity)
        notify({ message: t('peers.network.saved') })
      }
    } catch (failure) {
      if (!signal.aborted) setNetworkError(errorCode(failure))
    } finally {
      if (!signal.aborted) setSaving(false)
    }
  }

  async function probeSelf() {
    const signal = scope.current?.signal
    if (!signal || probing) return
    const target = endpoint.trim()
    if (!target) return
    setProbing(true)
    setProbeResult(undefined)
    try {
      const result = await api.invoke<HumanSelfProbeResult>(
        'network.probeSelf',
        { endpoint: target },
        signal,
      )
      if (!signal.aborted) setProbeResult(result)
    } catch {
      if (!signal.aborted) {
        setProbeResult({
          ok: false,
          endpoint: target,
          checkedAt: new Date().toISOString(),
          error: 'unreachable',
        })
      }
    } finally {
      if (!signal.aborted) setProbing(false)
    }
  }

  const reachabilityScope = localReachabilityScope(local)

  return (
    <Drawer
      size="md"
      eyebrow={t('peers.network.drawerEyebrow')}
      title={t('peers.network.drawerTitle')}
      description={t('peers.network.drawerDesc')}
      closeLabel={t('peers.network.close')}
      busy={saving}
      onDismiss={onDismiss}
      footer={
        <>
          <Button variant="ghost" disabled={saving} onClick={onDismiss}>
            {t('peers.network.close')}
          </Button>
          {supported && !loading && (
            <Button
              type="submit"
              form={formId}
              variant="primary"
              disabled={saving}
              data-network-save=""
            >
              {t(saving ? 'peers.network.saving' : 'peers.network.save')}
            </Button>
          )}
        </>
      }
    >
      <div className={css.summary}>
        <div className={css.summaryRow}>
          <LocalReachabilityBadge local={local} t={t} />
          <span className={css.endpoint}>
            <bdi>{local.endpoint || t('peers.network.noInboundEndpoint')}</bdi>
          </span>
        </div>
        <p className={css.hint}>
          {t(
            reachabilityScope === 'direct_https'
              ? 'peers.network.hintDirect'
              : reachabilityScope === 'outbound_only'
                ? 'peers.network.hintOutbound'
                : 'peers.network.hintLoopback',
          )}
        </p>
      </div>

      {loading && !config ? (
        <LoadingState message={t('peers.network.loading')} />
      ) : !supported ? (
        <NoticeBanner tone="warning">{t('error.unavailable')}</NoticeBanner>
      ) : (
        <form
          id={formId}
          className={css.form}
          data-network-config-panel=""
          onSubmit={(event) => void save(event)}
        >
          <Field label={t('peers.network.modeLabel')}>
            <SegmentedControl
              label={t('peers.network.modeLabel')}
              value={mode}
              disabled={saving}
              onChange={(next) => {
                const resolved = next === 'direct_https' || next === 'outbound_only' ? next : 'auto'
                setMode(resolved)
                setProbeResult(undefined)
                setNetworkError(undefined)
              }}
              options={[
                { value: 'auto', label: t('peers.network.modeAuto') },
                { value: 'outbound_only', label: t('peers.network.modeOutbound') },
                { value: 'direct_https', label: t('peers.network.modeDirect') },
              ]}
            />
          </Field>

          {mode !== 'outbound_only' && (
            <div className={css.group}>
              <Field
                label={t('peers.network.endpointLabel')}
                hint={
                  config?.managedByEnv?.endpoint ? t('peers.network.envManagedEndpoint') : undefined
                }
              >
                {(control) => (
                  <div className={css.inputRow}>
                    <Input
                      {...control}
                      className={css.inputFlex}
                      type="url"
                      dir="ltr"
                      value={endpoint}
                      readOnly={saving || Boolean(config?.managedByEnv?.endpoint)}
                      placeholder={t('peers.network.endpointPlaceholder')}
                      onChange={(event) => {
                        setEndpoint(event.currentTarget.value)
                        setProbeResult(undefined)
                        setNetworkError(undefined)
                      }}
                    />
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={probing || !endpoint.trim()}
                      data-network-probe-self=""
                      onClick={() => void probeSelf()}
                    >
                      {t(probing ? 'peers.network.probing' : 'peers.network.probeSelf')}
                    </Button>
                  </div>
                )}
              </Field>
              {Array.isArray(config?.candidates) && config.candidates.length > 0 && (
                <div className={css.candidates}>
                  <span className={css.candidateLabel}>{t('peers.network.candidates')}</span>
                  {config.candidates.map((candidate) => (
                    <Chip
                      key={candidate.url}
                      tone="accent"
                      disabled={saving || Boolean(config.managedByEnv?.endpoint)}
                      onClick={() => {
                        setEndpoint(candidate.url)
                        setMode('direct_https')
                        setProbeResult(undefined)
                      }}
                    >
                      {candidate.label}
                    </Chip>
                  ))}
                </div>
              )}
              {probeResult && (
                <NoticeBanner tone={probeResult.ok ? 'success' : 'warning'} role="status">
                  {t(
                    probeResult.ok
                      ? 'peers.network.probeOk'
                      : `peers.network.probeError.${probeResult.error ?? 'unreachable'}`,
                  )}
                </NoticeBanner>
              )}
            </div>
          )}

          <Field
            label={t('peers.network.portLabel')}
            hint={t(
              config?.managedByEnv?.port
                ? 'peers.network.envManagedPort'
                : 'peers.network.portHint',
            )}
          >
            {(control) => (
              <Input
                {...control}
                className={css.portInput}
                inputMode="numeric"
                dir="ltr"
                value={port}
                readOnly={saving || Boolean(config?.managedByEnv?.port)}
                placeholder={t('peers.network.portPlaceholder')}
                onChange={(event) => {
                  setPort(event.currentTarget.value.replace(/[^0-9]/g, ''))
                  setNetworkError(undefined)
                }}
              />
            )}
          </Field>

          {networkError && (
            <NoticeBanner tone="danger" role="alert">
              {t(`error.${networkError}`)}
            </NoticeBanner>
          )}
        </form>
      )}
    </Drawer>
  )
}
