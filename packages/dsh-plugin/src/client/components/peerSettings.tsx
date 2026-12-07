import * as React from 'react'
import type { CoworkerStore } from '../store.js'
import type { CoworkerUiState } from '../types.js'
import type { Translate } from './chat/shared.js'
import {
  Button,
  CheckboxControl,
  CollapsibleSection,
  Field,
  SwitchControl,
  TextInput,
  copyText,
} from './ui.js'

/** Policy for our node is separate from permissions granted to a direct peer. */
export function PeerNetworkSettings({
  state,
  actions,
  t,
}: {
  state: CoworkerUiState
  actions: CoworkerStore
  t: Translate
}): React.ReactElement {
  const node = state.imNode
  const [backup, setBackup] = React.useState(''),
    [password, setPassword] = React.useState(''),
    [card, setCard] = React.useState(''),
    [entry, setEntry] = React.useState(''),
    [busy, setBusy] = React.useState(false),
    [error, setError] = React.useState(''),
    [wipeIdentity, setWipeIdentity] = React.useState(false)
  const run = async (fn: () => Promise<unknown>) => {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      await fn()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }
  if (!node)
    return (
      <Button onClick={() => void run(() => actions.refreshHumanIm())}>{t('common.retry')}</Button>
    )
  const settings = node.settings
  return (
    <section className="cw-peer-card">
      <h3>{t('peer.globalSettings')}</h3>
      <Field label={t('peer.nodeId')}>
        <code>{node.node_id}</code>
      </Field>
      {(['participant', 'relay', 'host'] as const).map((cap) => (
        <SwitchControl
          key={cap}
          label={t(`im.cap.${cap}`)}
          checked={settings.capabilities?.[cap] === true}
          disabled={busy}
          onChange={(next) =>
            void run(() =>
              actions.updateHumanImSettings({
                capabilities: { ...settings.capabilities, [cap]: next },
              }),
            )
          }
        />
      ))}
      <SwitchControl
        label={t('peer.autoJoin')}
        description={t('peer.autoJoinGlobalHint')}
        checked={settings.allow_auto_join_rooms === true}
        disabled={busy}
        onChange={(next) =>
          void run(() => actions.updateHumanImSettings({ allow_auto_join_rooms: next }))
        }
      />
      <Button
        disabled={busy}
        onClick={() => void run(async () => setCard(await actions.exportImPairing()))}
      >
        {t('peer.copyBundle')}
      </Button>
      {card && (
        <>
          <textarea aria-label={t('peer.copyBundle')} readOnly value={card} />
          <Button onClick={() => void copyText(card)}>{t('peer.copyBundleAction')}</Button>
        </>
      )}
      <CollapsibleSection title={t('identity.syncTitle')} description={t('identity.syncHint')}>
        <Field label={t('identity.exportPassphrase')}>
          <TextInput
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
        </Field>
        <Button
          disabled={!password || busy}
          onClick={() =>
            void run(async () => {
              setBackup(await actions.exportImIdentity(password))
              setPassword('')
            })
          }
        >
          {t('identity.exportAction')}
        </Button>
        <textarea
          aria-label={t('identity.importBundle')}
          value={backup}
          onChange={(e) => setBackup(e.target.value)}
        />
        <Button
          disabled={!password || !backup || busy}
          onClick={() =>
            void run(async () => {
              await actions.importImIdentity(backup, password)
              setPassword('')
              setBackup('')
            })
          }
        >
          {t('identity.importAction')}
        </Button>
      </CollapsibleSection>
      <CollapsibleSection title={t('im.resetTitle')} description={t('im.resetHint')}>
        <CheckboxControl
          label={t('im.resetIncludeIdentity')}
          checked={wipeIdentity}
          onChange={setWipeIdentity}
        />
        <Button
          danger
          disabled={busy}
          onClick={() => {
            if (!window.confirm(t('im.resetConfirm'))) return
            void run(async () => {
              await actions.resetLocalData(wipeIdentity)
              setWipeIdentity(false)
            })
          }}
        >
          {t('im.resetAction')}
        </Button>
      </CollapsibleSection>
      <Field label={t('peer.addBundle')}>
        <TextInput value={entry} onChange={(e) => setEntry(e.target.value)} />
      </Field>
      <Button
        disabled={!entry.trim() || busy}
        onClick={() =>
          void run(async () => {
            await actions.imCall('im.addPeer', { card: entry.trim() })
            setEntry('')
            await actions.refreshImPeers()
          })
        }
      >
        {t('peer.addAction')}
      </Button>
      {state.imPeers.map((peer) => (
        <article key={peer.node_id} className="cw-peer-row">
          <strong>{peer.name || peer.node_id}</strong>
          <code>{peer.node_id}</code>
          <div>
            {t('im.lastVerified')}: {peer.last_verified_at ?? '—'}
          </div>
          <SwitchControl
            label={t('peer.enabled')}
            checked={peer.enabled !== false}
            disabled={busy}
            onChange={(enabled) =>
              void run(async () => {
                await actions.imCall('im.updatePeer', { node_id: peer.node_id, enabled })
                await actions.refreshImPeers()
              })
            }
          />
          <SwitchControl
            label={t('im.allowRelay')}
            checked={peer.allow_relay === true}
            disabled={busy}
            onChange={(allow_relay) =>
              void run(async () => {
                await actions.imCall('im.updatePeer', { node_id: peer.node_id, allow_relay })
                await actions.refreshImPeers()
              })
            }
          />
          <Button
            disabled={busy}
            onClick={() =>
              void run(async () => {
                await actions.imCall('im.probePeer', { node_id: peer.node_id })
                await actions.refreshImPeers()
              })
            }
          >
            {t('im.probe')}
          </Button>
          <Button
            disabled={busy}
            onClick={() =>
              void run(async () => {
                await actions.imCall('im.removePeer', { node_id: peer.node_id })
                await actions.refreshImPeers()
              })
            }
          >
            {t('peer.remove')}
          </Button>
        </article>
      ))}
      {error && <div role="alert">{error}</div>}
    </section>
  )
}
