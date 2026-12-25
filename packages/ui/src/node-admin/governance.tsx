import { adminClass } from './classes.js'
import { Avatar, Button, Tag, useToast } from '../primitives/index.js'
import { useId, useRef, useState, type ReactNode, type RefObject } from 'react'
import { Bubble, Copy, Folder, Members, Plus, Shield, Wave } from '../icons/index.js'
import type { HumanImIdentity, Translate } from './model.js'
import { useOwnedSignal } from './model.js'

export type GovernanceSectionKey = 'identity' | 'hosted' | 'relay' | 'security'

const sections = [
  { key: 'identity', label: 'governance.identity', Icon: Members },
  { key: 'hosted', label: 'governance.hosted', Icon: Folder },
  { key: 'relay', label: 'governance.relay', Icon: Wave },
  { key: 'security', label: 'governance.security', Icon: Shield },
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
    <span className={adminClass('cwg-caps')} role="group" aria-label={t('governance.capabilities')}>
      {active.map(({ key, label }) => (
        <Tag key={key} tone={key === 'host' ? 'accent' : key === 'roomDm' ? 'muted' : 'neutral'}>
          {t(label)}
        </Tag>
      ))}
    </span>
  )
}

/** The node & governance settings page: a full-height local navigation column
    over the identity, hosted-room, relay/outbox and key-backup sections, with
    the local node card above the selected section. */
export function GovernanceSettings({
  nodeId,
  actorId,
  endpoint,
  pairingCode,
  capabilities,
  section,
  onSectionChange,
  onClose,
  onCreateRoom,
  titleRef,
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
  /** Leave the settings page for the conversation list. */
  onClose?: () => void
  /** Open the room/space creation pane. */
  onCreateRoom?: () => void
  /** Focus target when another surface opens the settings page. */
  titleRef?: RefObject<HTMLHeadingElement | null>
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
        <div className={adminClass('cwg-nav-main')}>
          <h1 ref={titleRef} id={title} className={adminClass('cwg-title')} tabIndex={-1}>
            {t('governance.title')}
          </h1>
          <div className={adminClass('cwg-items')}>
            {sections.map(({ key, label, Icon }) => (
              <button
                key={key}
                type="button"
                className={adminClass('cwg-item')}
                aria-current={section === key ? 'page' : undefined}
                onClick={() => onSectionChange(key)}
              >
                <span className={adminClass('cwg-item-icon')} aria-hidden="true">
                  <Icon size={16} />
                </span>
                <span>{t(label)}</span>
              </button>
            ))}
          </div>
        </div>
        <div className={adminClass('cwg-nav-foot')}>
          <div className={adminClass('cwg-nav-divider')} />
          {onClose && (
            <button type="button" className={adminClass('cwg-item')} onClick={onClose}>
              <span className={adminClass('cwg-item-icon')} aria-hidden="true">
                <Bubble size={16} />
              </span>
              <span>{t('governance.backToChats')}</span>
            </button>
          )}
          {onCreateRoom && (
            <button type="button" className={adminClass('cwg-item')} onClick={onCreateRoom}>
              <span className={adminClass('cwg-item-icon')} aria-hidden="true">
                <Plus size={16} />
              </span>
              <span>{t('governance.createRoom')}</span>
            </button>
          )}
        </div>
      </nav>
      <div className={adminClass('cwg-content')}>
        <section className={adminClass('cwg-card cwg-self')} aria-label={t('governance.nodeTitle')}>
          <header className={adminClass('cwg-identity')}>
            <div className={adminClass('cwg-node')}>
              <Avatar
                className={adminClass('cwg-avatar')}
                initials="im"
                name="im"
                id={nodeId}
                size={40}
              />
              <div className={adminClass('cwg-node-text')}>
                <div className={adminClass('cwg-node-name-row')}>
                  <p className={adminClass('cwg-node-name')}>{t('governance.nodeName')}</p>
                  <span className={adminClass('cwg-online')}>
                    <span className={adminClass('cwg-online-dot')} aria-hidden="true" />
                    {t('governance.online')}
                  </span>
                  <CapabilityTags capabilities={capabilities} t={t} />
                </div>
                <p className={adminClass('cwg-node-meta')}>
                  <bdi className={adminClass('cwg-node-code')}>{nodeId}</bdi>
                  <span className={adminClass('cwg-node-sep')} aria-hidden="true">
                    ·
                  </span>
                  <span>
                    {t('pairing.actorId')}: {actorId}
                    <span className={adminClass('cwg-node-sep')} aria-hidden="true">
                      {' '}
                      ·{' '}
                    </span>
                    {t('pairing.endpoint')}: <bdi>{endpoint}</bdi>
                  </span>
                </p>
              </div>
            </div>
            <div className={adminClass('cwg-node-actions')}>
              <Button
                type="button"
                size="sm"
                className={adminClass('cwg-copy')}
                onClick={() => void copy('id')}
              >
                <Copy size={14} />
                {t('governance.copyId')}
              </Button>
              <Button
                type="button"
                size="sm"
                className={adminClass('cwg-copy')}
                disabled={!pairingCode}
                onClick={() => void copy('code')}
              >
                <Copy size={14} />
                {t('governance.copyCode')}
              </Button>
            </div>
          </header>
          {copyFailed && (
            <p className={adminClass('cwg-copy-error')} role="status">
              {t('governance.copyFailed')}
            </p>
          )}
        </section>
        {section === 'identity' && identity}
        {section === 'hosted' && <section className={adminClass('cwg-card')}>{hosted}</section>}
        {section === 'relay' && <div className={adminClass('cwg-stack')}>{relay}</div>}
        {section === 'security' && <section className={adminClass('cwg-card')}>{security}</section>}
      </div>
    </div>
  )
}
