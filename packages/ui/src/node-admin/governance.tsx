import { adminClass } from './classes.js'
import { Avatar, Button, Tag, useToast } from '../primitives/index.js'
import { useId, useRef, useState, type ReactNode } from 'react'
import { Copy } from '../icons/index.js'
import css from './connectedPeers.module.css'
import type { HumanImIdentity, Translate } from './model.js'
import { useOwnedSignal } from './model.js'

export type GovernanceSectionKey = 'identity' | 'hosted' | 'relay' | 'security'

const sections = [
  { key: 'identity', label: 'governance.identity' },
  { key: 'hosted', label: 'governance.hosted' },
  { key: 'relay', label: 'governance.relay' },
  { key: 'security', label: 'governance.security' },
] as const

const capabilityLabels = [
  { key: 'host', label: 'governance.capability.host' },
  { key: 'roomDm', label: 'governance.capability.roomDm' },
  { key: 'relay', label: 'governance.capability.relay' },
] as const

function CapabilityTags({
  capabilities,
  t,
}: {
  capabilities?: HumanImIdentity['capabilities']
  t: Translate
}) {
  const active = capabilityLabels.filter(({ key }) => capabilities?.[key] === true)
  if (!active.length) return null
  return (
    <span className={css.govCaps}>
      {active.map(({ key, label }) => (
        <Tag key={key} tone="neutral">
          {t(label)}
        </Tag>
      ))}
    </span>
  )
}

/** The node & governance settings page: a controlled local nav over the
    identity, hosted rooms, relay and key-backup sections, with the local node
    card (capabilities and copy actions) above the selected section. */
export function GovernanceSettings({
  nodeId,
  actorId,
  endpoint,
  pairingCode,
  capabilities,
  section,
  onSectionChange,
  t,
  identity,
  hosted,
  relay,
  security,
}: {
  nodeId: string
  actorId: string
  endpoint: string
  pairingCode: string
  capabilities?: { host?: boolean; roomDm?: boolean; relay?: boolean }
  section: GovernanceSectionKey
  onSectionChange: (section: GovernanceSectionKey) => void
  t: Translate
  identity: ReactNode
  hosted: ReactNode
  relay: ReactNode
  security: ReactNode
}) {
  const title = useId()
  const notify = useToast()
  const scope = useOwnedSignal()
  const copying = useRef<'id' | 'code' | null>(null)
  const [copyFailed, setCopyFailed] = useState<'id' | 'code'>()

  async function copy(kind: 'id' | 'code') {
    const signal = scope.current?.signal
    const value = kind === 'id' ? nodeId : pairingCode
    if (!signal || copying.current || !value) return
    copying.current = kind
    setCopyFailed(undefined)
    try {
      await navigator.clipboard.writeText(value)
      if (!signal.aborted) {
        notify({
          message: t(kind === 'id' ? 'governance.copiedId' : 'governance.copiedCode'),
        })
      }
    } catch {
      if (!signal.aborted) setCopyFailed(kind)
    } finally {
      copying.current = null
    }
  }

  return (
    <div className={adminClass('admin-surface cwg-shell')}>
      <nav className={adminClass('cwg-nav')} aria-labelledby={title}>
        <h1 id={title} className={adminClass('cwg-title')} tabIndex={-1}>
          {t('governance.title')}
        </h1>
        <div className={adminClass('cwg-items')}>
          {sections.map(({ key, label }) => (
            <button
              key={key}
              type="button"
              className={adminClass('cwg-item')}
              aria-current={section === key ? 'page' : undefined}
              onClick={() => onSectionChange(key)}
            >
              {t(label)}
            </button>
          ))}
        </div>
      </nav>
      <div className={adminClass('cwg-content')}>
        <section className={adminClass('cwg-card')} aria-label={t('governance.nodeTitle')}>
          <header className={adminClass('cwg-identity')}>
            <div className={adminClass('cwg-node')}>
              <Avatar name={actorId} id={nodeId} size={44} />
              <span
                className={adminClass('cwg-node-status')}
                role="img"
                aria-label={t('governance.online')}
              />
              <div className={adminClass('cwg-node-text')}>
                <p className={adminClass('cwg-node-name')}>{t('governance.nodeName')}</p>
                <p className={adminClass('cwg-node-id')}>
                  <bdi>{nodeId}</bdi>
                </p>
                <p className={adminClass('cwg-node-id cwg-node-meta')}>
                  <bdi>
                    {t('pairing.actorId')}: {actorId} · {t('pairing.endpoint')}: {endpoint}
                  </bdi>
                </p>
              </div>
            </div>
            <div className={css.govActions}>
              <span className={adminClass('cwg-pill')} data-tone="success">
                {t('governance.online')}
              </span>
              <CapabilityTags capabilities={capabilities} t={t} />
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className={adminClass('cwg-chip')}
                onClick={() => void copy('id')}
              >
                <Copy />
                {t('governance.copyId')}
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className={adminClass('cwg-chip')}
                disabled={!pairingCode}
                onClick={() => void copy('code')}
              >
                <Copy />
                {t('governance.copyCode')}
              </Button>
            </div>
          </header>
          {copyFailed && (
            <p className={css.copyError} role="status">
              {t('governance.copyFailed')}
            </p>
          )}
        </section>
        {section === 'identity' && identity}
        {section === 'hosted' && <section className={adminClass('cwg-card')}>{hosted}</section>}
        {section === 'relay' && <div className={css.sectionStack}>{relay}</div>}
        {section === 'security' && <section className={adminClass('cwg-card')}>{security}</section>}
      </div>
    </div>
  )
}
