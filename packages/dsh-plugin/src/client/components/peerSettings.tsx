import * as React from 'react'
import {
  IconCopyOutlineRegular,
  IconRefreshOutlineRegular,
  IconTrashOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { CoworkerStore } from '../store.js'
import type {
  CoworkerPeersView,
  CoworkerUiState,
  ExposedSpritesPolicy,
  PeerRecordView,
} from '../types.js'
import {
  Badge,
  Button,
  CollapsibleSection,
  Field,
  KeyIcon,
  LinkIcon,
  NetworkIcon,
  Select,
  ShieldCheckIcon,
  SwitchControl,
  SwitchRow,
  TextInput,
  colors,
  copyText,
} from './ui.js'
import { RoomMigrationWizard } from './migrationWizard.js'

type Translate = (key: string, vars?: Record<string, string | number>) => string

function nodeIdOf(state: CoworkerUiState, coworkerId: string): string | null {
  const coworker = state.coworkers.find((item) => item.id === coworkerId)
  return coworker?.nodeId ?? state.peersByCoworker[coworkerId]?.nodeId ?? null
}

function policyOf(policy: ExposedSpritesPolicy | undefined): 'none' | 'all' | 'custom' {
  if (policy === 'all' || policy === 'none') return policy
  if (Array.isArray(policy)) return 'custom'
  return 'none'
}

function spriteListText(policy: ExposedSpritesPolicy | undefined): string {
  return Array.isArray(policy) ? policy.join(', ') : ''
}

function parseSpriteList(value: string): string[] {
  return value
    .split(/[,，\s]+/)
    .map((item) => item.trim())
    .filter(Boolean)
}

/**
 * Cross-node federation settings: the human's independent Ed25519 identity,
 * multi-device sync, mutual F2F pairing, per-node peer policy, and trusted
 * peer management.
 */
export function PeerNetworkSettings(props: {
  t: Translate
  state: CoworkerUiState
  actions: CoworkerStore
}): React.ReactElement {
  const { t, state, actions } = props
  const identity = state.humanIdentity
  const [identityBusy, setIdentityBusy] = React.useState(false)
  const [identityError, setIdentityError] = React.useState<string | null>(null)
  const [identityCopied, setIdentityCopied] = React.useState(false)
  const [exportPassphrase, setExportPassphrase] = React.useState('')
  const [exportBundle, setExportBundle] = React.useState('')
  const [exportBusy, setExportBusy] = React.useState(false)
  const [importBundle, setImportBundle] = React.useState('')
  const [importPassphrase, setImportPassphrase] = React.useState('')
  const [importBusy, setImportBusy] = React.useState(false)
  const [syncNotice, setSyncNotice] = React.useState<string | null>(null)

  const [selectedCoworkerId, setSelectedCoworkerId] = React.useState('')
  const [bundle, setBundle] = React.useState('')
  const [bundleBusy, setBundleBusy] = React.useState(false)
  const [bundleCopied, setBundleCopied] = React.useState(false)
  const [cardEnabled, setCardEnabled] = React.useState(false)
  const [spritesPolicy, setSpritesPolicy] = React.useState<'none' | 'all' | 'custom'>('none')
  const [customSprites, setCustomSprites] = React.useState('')
  const [settingsBusy, setSettingsBusy] = React.useState(false)
  const [peerBusy, setPeerBusy] = React.useState<string | null>(null)
  const [pairBusy, setPairBusy] = React.useState<string | null>(null)
  const [peerCustom, setPeerCustom] = React.useState<Record<string, string>>({})
  const [networkError, setNetworkError] = React.useState<string | null>(null)
  const [networkNotice, setNetworkNotice] = React.useState<string | null>(null)

  const [addBundle, setAddBundle] = React.useState('')
  const [addName, setAddName] = React.useState('')
  const [addAuthToken, setAddAuthToken] = React.useState('')
  const [addAutoJoin, setAddAutoJoin] = React.useState(true)
  const [addBusy, setAddBusy] = React.useState(false)

  const selectedCoworker =
    state.peersByCoworker[selectedCoworkerId] ??
    (selectedCoworkerId ? null : (Object.values(state.peersByCoworker)[0] ?? null))
  const selectedId = selectedCoworker?.coworkerId ?? ''

  React.useEffect(() => {
    void actions.refreshIdentity()
    void actions.refreshPeersOverview()
  }, [actions])

  React.useEffect(() => {
    if (state.coworkers.length === 0) {
      setSelectedCoworkerId('')
      return
    }
    const exists = state.coworkers.some((coworker) => coworker.id === selectedCoworkerId)
    if (exists) return
    setSelectedCoworkerId(state.activeCoworkerId ?? state.coworkers[0]?.id ?? '')
  }, [state.activeCoworkerId, state.coworkers, selectedCoworkerId])

  React.useEffect(() => {
    const settings = selectedCoworker?.settings
    setCardEnabled(settings?.public_card_enabled === true)
    setSpritesPolicy(policyOf(settings?.default_exposed_sprites))
    setCustomSprites(spriteListText(settings?.default_exposed_sprites))
    setBundle('')
    setBundleCopied(false)
  }, [
    selectedId,
    selectedCoworker?.settings?.public_card_enabled,
    selectedCoworker?.settings?.default_exposed_sprites,
  ])

  const refreshIdentity = async (): Promise<void> => {
    if (identityBusy) return
    setIdentityBusy(true)
    setIdentityError(null)
    try {
      await actions.refreshIdentity()
    } catch (failure) {
      setIdentityError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      setIdentityBusy(false)
    }
  }

  const copy = async (value: string, mark: (next: boolean) => void): Promise<void> => {
    const ok = await copyText(value)
    mark(ok)
    if (!ok) setIdentityError(t('settings.clipboardUnavailable'))
  }

  const exportIdentity = async (): Promise<void> => {
    if (exportBusy) return
    setIdentityError(null)
    setSyncNotice(null)
    setExportBusy(true)
    try {
      const result = await actions.exportHumanIdentity(exportPassphrase)
      setExportBundle(result.bundle)
      setExportPassphrase('')
    } catch (failure) {
      setIdentityError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      setExportBusy(false)
    }
  }

  const importIdentity = async (): Promise<void> => {
    if (importBusy) return
    setIdentityError(null)
    setSyncNotice(null)
    setImportBusy(true)
    try {
      const imported = await actions.importHumanIdentity(importBundle, importPassphrase)
      if (!imported) throw new Error(t('common.error'))
      setImportBundle('')
      setImportPassphrase('')
      setSyncNotice(t('identity.imported'))
    } catch (failure) {
      setIdentityError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      setImportBusy(false)
    }
  }

  const loadBundle = async (): Promise<void> => {
    if (!selectedId || bundleBusy) return
    setBundleBusy(true)
    setNetworkError(null)
    try {
      const result = await actions.getPeerBundle(selectedId)
      if (!result.bundle) throw new Error(t('peer.bundleUnavailable'))
      setBundle(result.bundle)
      setBundleCopied(false)
    } catch (failure) {
      setNetworkError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      setBundleBusy(false)
    }
  }

  const saveSettings = async (patch: {
    publicCardEnabled?: boolean
    defaultExposedSprites?: ExposedSpritesPolicy
  }): Promise<void> => {
    if (!selectedId || settingsBusy) return
    setSettingsBusy(true)
    setNetworkError(null)
    setNetworkNotice(null)
    try {
      await actions.updatePeerSettings(selectedId, patch)
      setNetworkNotice(t('peer.settingsSaved'))
    } catch (failure) {
      setNetworkError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      setSettingsBusy(false)
    }
  }

  const addPeer = async (): Promise<void> => {
    if (!selectedId || addBusy || !addBundle.trim()) return
    setAddBusy(true)
    setNetworkError(null)
    setNetworkNotice(null)
    try {
      await actions.addPeer(selectedId, {
        cardOrBundle: addBundle.trim(),
        ...(addName.trim() ? { displayName: addName.trim() } : {}),
        ...(addAuthToken.trim() ? { authToken: addAuthToken.trim() } : {}),
        allowAutoJoinRooms: addAutoJoin,
      })
      setAddBundle('')
      setAddName('')
      setAddAuthToken('')
      setNetworkNotice(t('peer.added'))
    } catch (failure) {
      setNetworkError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      setAddBusy(false)
    }
  }

  const togglePeer = async (
    peer: PeerRecordView,
    patch: {
      enabled?: boolean
      allowAutoJoinRooms?: boolean
      exposedSprites?: ExposedSpritesPolicy
    },
  ): Promise<void> => {
    if (!selectedId || peerBusy) return
    setPeerBusy(peer.node_id)
    setNetworkError(null)
    setNetworkNotice(null)
    try {
      await actions.updatePeer(selectedId, peer.node_id, patch)
    } catch (failure) {
      setNetworkError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      setPeerBusy(null)
    }
  }

  const removePeer = async (peer: PeerRecordView): Promise<void> => {
    if (!selectedId || peerBusy) return
    setPeerBusy(peer.node_id)
    setNetworkError(null)
    setNetworkNotice(null)
    try {
      await actions.removePeer(selectedId, peer.node_id)
      setNetworkNotice(t('peer.removed'))
    } catch (failure) {
      setNetworkError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      setPeerBusy(null)
    }
  }

  const pair = async (coworkerAId: string, coworkerBId: string): Promise<void> => {
    if (pairBusy) return
    setPairBusy(`${coworkerAId}::${coworkerBId}`)
    setNetworkError(null)
    setNetworkNotice(null)
    try {
      await actions.pairCoworkers(coworkerAId, coworkerBId)
      setNetworkNotice(t('peer.paired'))
    } catch (failure) {
      setNetworkError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      setPairBusy(null)
    }
  }

  const unpair = async (coworkerAId: string, coworkerBId: string): Promise<void> => {
    if (pairBusy) return
    setPairBusy(`${coworkerAId}::${coworkerBId}`)
    setNetworkError(null)
    setNetworkNotice(null)
    try {
      await actions.unpairCoworkers(coworkerAId, coworkerBId)
      setNetworkNotice(t('peer.unpaired'))
    } catch (failure) {
      setNetworkError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      setPairBusy(null)
    }
  }

  const directlyPaired = (coworkerAId: string, coworkerBId: string): boolean => {
    const nodeA = nodeIdOf(state, coworkerAId)
    const nodeB = nodeIdOf(state, coworkerBId)
    if (!nodeA || !nodeB) return false
    const rosterA = state.peersByCoworker[coworkerAId]
    const rosterB = state.peersByCoworker[coworkerBId]
    const aHasB = rosterA?.peers.some((peer) => peer.node_id === nodeB && peer.enabled)
    if (aHasB !== true) return false
    if (!rosterB || rosterB.adminAuthorized === false) return true
    return rosterB.peers.some((peer) => peer.node_id === nodeA && peer.enabled)
  }

  const coworkerPairs = (() => {
    const out: Array<{
      a: CoworkerUiState['coworkers'][number]
      b: CoworkerUiState['coworkers'][number]
    }> = []
    for (let index = 0; index < state.coworkers.length; index += 1) {
      for (let other = index + 1; other < state.coworkers.length; other += 1) {
        const a = state.coworkers[index]
        const b = state.coworkers[other]
        if (a && b) out.push({ a, b })
      }
    }
    return out
  })()

  const peerRows = (roster: CoworkerPeersView | null): React.ReactElement[] =>
    (roster?.peers ?? []).map((peer) => {
      const policy = policyOf(peer.exposed_sprites)
      const customValue = peerCustom[peer.node_id] ?? spriteListText(peer.exposed_sprites)
      return (
        <div key={peer.node_id} className="cw-peer-row">
          <div className="cw-peer-row-main">
            <span className="cw-peer-name">{peer.display_name || peer.node_id}</span>
            <span className="cw-peer-meta">{peer.node_id}</span>
            <span style={{ display: 'inline-flex', gap: 4, marginTop: 2 }}>
              <Badge tone={peer.kind === 'coworker' ? 'brand' : 'neutral'}>
                {peer.kind === 'coworker' ? t('peer.kind.coworker') : t('peer.kind.external')}
              </Badge>
              {peer.enabled ? null : <Badge tone="warning">{t('peer.disabledBadge')}</Badge>}
            </span>
          </div>
          <div className="cw-peer-actions">
            <SwitchControl
              label={t('peer.enabled')}
              checked={peer.enabled}
              disabled={peerBusy === peer.node_id}
              onChange={(next) => void togglePeer(peer, { enabled: next })}
            />
            <SwitchControl
              label={t('peer.autoJoin')}
              checked={peer.allow_auto_join_rooms}
              disabled={peerBusy === peer.node_id}
              onChange={(next) => void togglePeer(peer, { allowAutoJoinRooms: next })}
            />
            <Select
              value={policy}
              ariaLabel={t('peer.exposedSprites')}
              size="sm"
              disabled={peerBusy === peer.node_id}
              options={[
                { value: 'none', label: t('peer.sprites.none') },
                { value: 'all', label: t('peer.sprites.all') },
                { value: 'custom', label: t('peer.sprites.custom') },
              ]}
              onChange={(value) => {
                if (value === 'custom') {
                  setPeerCustom((current) => ({
                    ...current,
                    [peer.node_id]: spriteListText(peer.exposed_sprites),
                  }))
                  return
                }
                void togglePeer(peer, { exposedSprites: value as 'none' | 'all' })
              }}
            />
            {policy === 'custom' ? (
              <>
                <TextInput
                  value={customValue}
                  aria-label={t('peer.sprites.custom')}
                  placeholder={t('peer.sprites.customPlaceholder')}
                  onChange={(event) =>
                    setPeerCustom((current) => ({
                      ...current,
                      [peer.node_id]: event.target.value,
                    }))
                  }
                />
                <Button
                  small
                  disabled={peerBusy === peer.node_id}
                  onClick={() =>
                    void togglePeer(peer, {
                      exposedSprites: parseSpriteList(customValue),
                    })
                  }
                >
                  {t('peer.apply')}
                </Button>
              </>
            ) : null}
            <Button
              small
              danger
              icon={<IconTrashOutlineRegular size={14} />}
              disabled={peerBusy === peer.node_id}
              onClick={() => void removePeer(peer)}
            >
              {t('peer.remove')}
            </Button>
          </div>
        </div>
      )
    })

  return (
    <CollapsibleSection
      title={t('peer.sectionTitle')}
      description={t('peer.sectionHint')}
      icon={<NetworkIcon size={16} />}
      defaultOpen
    >
      <section className="cw-peer-card">
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
          <KeyIcon size={16} />
          <strong style={{ fontSize: 13, flex: 1, minWidth: 120 }}>{t('identity.title')}</strong>
          {identity ? (
            <Badge tone={identity.storageBackend === 'dsh_credentials' ? 'success' : 'warning'}>
              {identity.storageBackend === 'dsh_credentials'
                ? t('identity.storage.credentials')
                : t('identity.storage.file')}
            </Badge>
          ) : (
            <Badge tone="neutral">{t('identity.unavailable')}</Badge>
          )}
          <Button
            small
            icon={<IconRefreshOutlineRegular size={14} />}
            disabled={identityBusy}
            onClick={() => void refreshIdentity()}
          >
            {t('common.refresh')}
          </Button>
        </div>
        <div className="cw-identity-id">{identity?.identityId ?? '—'}</div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
          <Button
            small
            variant="ghost"
            icon={<IconCopyOutlineRegular size={14} />}
            disabled={!identity}
            onClick={() => {
              if (identity) void copy(identity.identityId, setIdentityCopied)
            }}
          >
            {identityCopied ? t('settings.copied') : t('identity.copyId')}
          </Button>
          <span style={{ fontSize: 11, color: colors.labelSecondary }}>
            {t('identity.isolationHint')}
          </span>
        </div>
        <CollapsibleSection
          variant="row"
          title={t('identity.syncTitle')}
          description={t('identity.syncHint')}
          icon={<ShieldCheckIcon size={15} />}
        >
          <Field label={t('identity.exportPassphrase')} hint={t('identity.exportHint')}>
            <TextInput
              type="password"
              value={exportPassphrase}
              placeholder={t('identity.passphrasePlaceholder')}
              onChange={(event) => setExportPassphrase(event.target.value)}
            />
          </Field>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            <Button
              small
              primary
              disabled={!exportPassphrase || exportBusy}
              onClick={() => void exportIdentity()}
            >
              {exportBusy ? t('settings.saving') : t('identity.exportAction')}
            </Button>
            {exportBundle ? (
              <Button
                small
                variant="ghost"
                icon={<IconCopyOutlineRegular size={14} />}
                onClick={() => void copy(exportBundle, setBundleCopied)}
              >
                {bundleCopied ? t('settings.copied') : t('identity.copyBundle')}
              </Button>
            ) : null}
          </div>
          {exportBundle ? (
            <textarea className="cw-pairing-bundle" readOnly value={exportBundle} />
          ) : null}
          <Field label={t('identity.importBundle')}>
            <TextInput
              value={importBundle}
              placeholder={t('identity.importBundlePlaceholder')}
              onChange={(event) => setImportBundle(event.target.value)}
            />
          </Field>
          <Field label={t('identity.importPassphrase')}>
            <TextInput
              type="password"
              value={importPassphrase}
              placeholder={t('identity.passphrasePlaceholder')}
              onChange={(event) => setImportPassphrase(event.target.value)}
            />
          </Field>
          <div>
            <Button
              small
              disabled={!importBundle || !importPassphrase || importBusy}
              onClick={() => void importIdentity()}
            >
              {importBusy ? t('settings.saving') : t('identity.importAction')}
            </Button>
          </div>
          {syncNotice ? (
            <div role="status" style={{ color: colors.success, fontSize: 11 }}>
              {syncNotice}
            </div>
          ) : null}
        </CollapsibleSection>
        {identityError ? (
          <div role="alert" style={{ color: colors.danger, fontSize: 11 }}>
            {identityError}
          </div>
        ) : null}
      </section>

      <section className="cw-peer-card">
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <LinkIcon size={16} />
          <strong style={{ fontSize: 13 }}>{t('peer.networkTitle')}</strong>
        </div>
        <div style={{ fontSize: 11, lineHeight: '18px', color: colors.labelSecondary }}>
          {t('peer.networkHint')}
        </div>

        <div style={{ fontSize: 12, fontWeight: 600, marginTop: 4 }}>
          {t('peer.quickPairTitle')}
        </div>
        {coworkerPairs.length === 0 ? (
          <div style={{ fontSize: 11, color: colors.labelSecondary }}>
            {t('peer.quickPairEmpty')}
          </div>
        ) : (
          coworkerPairs.map(({ a, b }) => {
            const key = `${a.id}::${b.id}`
            const direct = directlyPaired(a.id, b.id)
            const online = a.online && b.online
            const busy = pairBusy === key
            return (
              <div key={key} className="cw-peer-row">
                <div className="cw-peer-row-main">
                  <span className="cw-peer-name">
                    {a.displayName} ↔ {b.displayName}
                  </span>
                  <span className="cw-peer-meta">
                    {t('peer.pairStatus', {
                      a: a.id,
                      b: b.id,
                    })}
                  </span>
                </div>
                <Badge tone={!online ? 'neutral' : direct ? 'success' : 'warning'}>
                  {!online
                    ? t('peer.status.offline')
                    : direct
                      ? t('peer.status.direct')
                      : t('peer.status.bridged')}
                </Badge>
                <Button
                  small
                  primary={!direct}
                  variant={direct ? 'ghost' : 'primary'}
                  disabled={!online || busy}
                  onClick={() => (direct ? void unpair(a.id, b.id) : void pair(a.id, b.id))}
                >
                  {busy ? t('settings.saving') : direct ? t('peer.disconnect') : t('peer.connect')}
                </Button>
              </div>
            )
          })
        )}
      </section>

      <section className="cw-peer-card">
        <strong style={{ fontSize: 13 }}>{t('peer.manageTitle')}</strong>
        {state.coworkers.length === 0 ? (
          <div style={{ fontSize: 11, color: colors.labelSecondary }}>{t('peer.manageEmpty')}</div>
        ) : (
          <>
            <Field label={t('peer.selectCoworker')}>
              <Select
                value={selectedId}
                ariaLabel={t('peer.selectCoworker')}
                onChange={(value) => setSelectedCoworkerId(value)}
                options={state.coworkers.map((coworker) => ({
                  value: coworker.id,
                  label: `${coworker.displayName} · ${
                    coworker.online ? t('status.online') : t('status.offline')
                  }`,
                }))}
              />
            </Field>
            {selectedCoworker ? (
              <>
                <div className="cw-peer-meta">
                  {t('peer.nodeId')}: {selectedCoworker.nodeId ?? '—'}
                </div>
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                  <Button
                    small
                    icon={<IconCopyOutlineRegular size={14} />}
                    disabled={bundleBusy}
                    onClick={() => void loadBundle()}
                  >
                    {bundleBusy ? t('settings.copying') : t('peer.copyBundle')}
                  </Button>
                  {bundle ? (
                    <Button
                      small
                      variant="ghost"
                      onClick={() => void copy(bundle, setBundleCopied)}
                    >
                      {bundleCopied ? t('settings.copied') : t('peer.copyBundleAction')}
                    </Button>
                  ) : null}
                </div>
                {bundle ? <textarea className="cw-pairing-bundle" readOnly value={bundle} /> : null}
                {selectedCoworker.adminAuthorized ? null : (
                  <div
                    style={{
                      fontSize: 11,
                      lineHeight: '18px',
                      color: colors.warning,
                    }}
                  >
                    {t('peer.adminRequired')}
                  </div>
                )}
                <SwitchRow
                  label={t('peer.publicCard')}
                  description={t('peer.publicCardHint')}
                  checked={cardEnabled}
                  disabled={!selectedCoworker.adminAuthorized || settingsBusy}
                  onChange={(next) => {
                    setCardEnabled(next)
                    void saveSettings({ publicCardEnabled: next })
                  }}
                  bordered={false}
                />
                <Field label={t('peer.defaultSprites')} hint={t('peer.defaultSpritesHint')}>
                  <Select
                    value={spritesPolicy}
                    ariaLabel={t('peer.defaultSprites')}
                    disabled={!selectedCoworker.adminAuthorized || settingsBusy}
                    options={[
                      { value: 'none', label: t('peer.sprites.none') },
                      { value: 'all', label: t('peer.sprites.all') },
                      { value: 'custom', label: t('peer.sprites.custom') },
                    ]}
                    onChange={(value) => {
                      const next = value as 'none' | 'all' | 'custom'
                      setSpritesPolicy(next)
                      if (next !== 'custom') {
                        void saveSettings({ defaultExposedSprites: next })
                      }
                    }}
                  />
                </Field>
                {spritesPolicy === 'custom' ? (
                  <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                    <TextInput
                      value={customSprites}
                      placeholder={t('peer.sprites.customPlaceholder')}
                      onChange={(event) => setCustomSprites(event.target.value)}
                    />
                    <Button
                      small
                      disabled={!selectedCoworker.adminAuthorized || settingsBusy}
                      onClick={() =>
                        void saveSettings({
                          defaultExposedSprites: parseSpriteList(customSprites),
                        })
                      }
                    >
                      {t('peer.apply')}
                    </Button>
                  </div>
                ) : null}

                <div style={{ fontSize: 12, fontWeight: 600, marginTop: 6 }}>
                  {t('peer.addTitle')}
                </div>
                <Field label={t('peer.addCard')} hint={t('peer.addCardHint')}>
                  <textarea
                    className="cw-pairing-bundle"
                    value={addBundle}
                    placeholder={t('peer.addCardPlaceholder')}
                    onChange={(event) => setAddBundle(event.target.value)}
                  />
                </Field>
                <Field label={t('peer.addDisplayName')}>
                  <TextInput
                    value={addName}
                    placeholder={t('peer.addDisplayNamePlaceholder')}
                    onChange={(event) => setAddName(event.target.value)}
                  />
                </Field>
                <Field label={t('peer.addAuthToken')} hint={t('peer.addAuthTokenHint')}>
                  <TextInput
                    type="password"
                    value={addAuthToken}
                    placeholder={t('peer.addAuthTokenPlaceholder')}
                    onChange={(event) => setAddAuthToken(event.target.value)}
                  />
                </Field>
                <SwitchRow
                  label={t('peer.autoJoin')}
                  checked={addAutoJoin}
                  onChange={setAddAutoJoin}
                  bordered={false}
                />
                <div>
                  <Button
                    small
                    primary
                    disabled={addBusy || !addBundle.trim() || !selectedCoworker.adminAuthorized}
                    onClick={() => void addPeer()}
                  >
                    {addBusy ? t('settings.saving') : t('peer.addAction')}
                  </Button>
                </div>

                <div style={{ fontSize: 12, fontWeight: 600, marginTop: 6 }}>
                  {t('peer.trustedTitle')}
                </div>
                {selectedCoworker.peers.length === 0 ? (
                  <div style={{ fontSize: 11, color: colors.labelSecondary }}>
                    {t('peer.trustedEmpty')}
                  </div>
                ) : (
                  peerRows(selectedCoworker)
                )}
              </>
            ) : (
              <div style={{ fontSize: 11, color: colors.labelSecondary }}>
                {t('peer.manageEmpty')}
              </div>
            )}
          </>
        )}
      </section>

      <CollapsibleSection
        title={t('migration.batchSectionTitle')}
        description={t('migration.batchSectionHint')}
        icon={<LinkIcon size={16} />}
        defaultOpen={false}
      >
        <RoomMigrationWizard t={t} state={state} actions={actions} />
      </CollapsibleSection>

      {networkError ? (
        <div role="alert" style={{ color: colors.danger, fontSize: 11 }}>
          {networkError}
        </div>
      ) : null}
      {networkNotice ? (
        <div role="status" style={{ color: colors.success, fontSize: 11 }}>
          {networkNotice}
        </div>
      ) : null}
    </CollapsibleSection>
  )
}
