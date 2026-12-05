import * as React from 'react'
import type { CoworkerStore } from '../../store.js'
import type { CoworkerUiState, RoomFederationStatusView } from '../../types.js'
import { Badge, Button, LinkIcon, NetworkIcon, ShieldCheckIcon, colors } from '../ui.js'
import type { Translate } from './shared.js'

/**
 * Compact federation status above a room transcript.
 *
 * Unpaired remote CoWorkers are reachable only while DSH is running, so the
 * banner says that plainly and offers the one-click mutual pairing that makes
 * the room offline-capable afterwards.
 */
export function FederationBanner(props: {
  t: Translate
  state: CoworkerUiState
  actions: CoworkerStore
  hostCoworkerId: string
  roomId: string
  federation: RoomFederationStatusView
}): React.ReactElement | null {
  const { t, actions, hostCoworkerId, roomId, federation } = props
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const [paired, setPaired] = React.useState(false)

  const unpairedKey = federation.unpairedCoworkerIds.filter((id) => id).join(',')
  React.useEffect(() => {
    setPaired(false)
    setError(null)
  }, [hostCoworkerId, roomId, unpairedKey])

  if (federation.mode === 'local_only') return null

  const unpaired = federation.unpairedCoworkerIds.filter((id) => id)
  const directCount = federation.remoteNodes.filter((node) => node.directPaired).length
  const bridged = federation.mode === 'dsh_bridged' || federation.mode === 'mixed'

  const connectDirectly = async (): Promise<void> => {
    if (busy || unpaired.length === 0) return
    setBusy(true)
    setError(null)
    try {
      for (const coworkerId of unpaired) {
        await actions.pairCoworkers(hostCoworkerId, coworkerId)
      }
      setPaired(true)
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      setBusy(false)
    }
  }

  const nodeBadge = (node: RoomFederationStatusView['remoteNodes'][number]): React.ReactElement =>
    React.createElement(
      'span',
      {
        key: node.nodeId,
        title: `${node.displayName} · ${node.nodeId}`,
        style: { display: 'inline-flex', alignItems: 'center', gap: 4 },
      },
      React.createElement(
        Badge,
        { tone: node.directPaired ? 'success' : 'warning' },
        node.directPaired
          ? `${node.displayName} · ${t('federation.directShort')}`
          : `${node.displayName} · ${t('federation.bridgedShort')}`,
      ),
    )

  return React.createElement(
    'section',
    { className: 'cw-federation-banner', role: 'status', 'aria-label': t('federation.title') },
    React.createElement(
      'div',
      { className: 'cw-federation-banner-row' },
      React.createElement(
        'span',
        { className: 'cw-nav-icon', style: { width: 16, flexBasis: 16 } },
        bridged
          ? React.createElement(NetworkIcon, { size: 15 })
          : React.createElement(ShieldCheckIcon, { size: 15 }),
      ),
      React.createElement(
        'span',
        { className: 'cw-federation-banner-text' },
        bridged ? t('federation.bridgedHint') : t('federation.directHint'),
      ),
      bridged && unpaired.length > 0
        ? React.createElement(
            Button,
            {
              small: true,
              primary: true,
              disabled: busy || paired,
              icon: React.createElement(LinkIcon, { size: 14 }),
              onClick: () => void connectDirectly(),
            },
            busy
              ? t('federation.pairing')
              : paired
                ? t('federation.paired')
                : t('federation.connectDirectly'),
          )
        : null,
    ),
    federation.remoteNodes.length > 0
      ? React.createElement(
          'div',
          { className: 'cw-federation-nodes' },
          React.createElement(
            'span',
            { style: { fontSize: 11, color: colors.labelTertiary } },
            t('federation.remoteNodes', {
              direct: directCount,
              total: federation.remoteNodes.length,
            }),
          ),
          federation.remoteNodes.map(nodeBadge),
        )
      : null,
    error
      ? React.createElement(
          'div',
          { role: 'alert', style: { color: colors.danger, fontSize: 11 } },
          `${t('federation.pairFailed')}: ${error}`,
        )
      : null,
  )
}
