import { adminClass } from './classes.js'
import { Avatar, Tag, useToast } from '../primitives/index.js'
import { CopyButton } from '../patterns/index.js'
import { useId, useState, type ReactNode, type RefObject } from 'react'
import { Bubble, Folder, Members, Plus, Shield, Wave } from '../icons/index.js'
import type { HumanImIdentity, Translate } from './model.js'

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
  reachability,
  nodeActions,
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
  /** Optional reachability status tag displayed beside the online status. */
  reachability?: ReactNode
  /** Optional host-supplied actions rendered beside the local node copy buttons. */
  nodeActions?: ReactNode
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
  const [copyFailed, setCopyFailed] = useState(false)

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
                  <Tag shape="pill" tone="success" dot>
                    {t('governance.online')}
                  </Tag>
                  {reachability}
                  <CapabilityTags capabilities={capabilities} t={t} />
                </div>
                <p className={adminClass('cwg-node-meta')}>
                  <bdi className={adminClass('cwg-node-code')}>{nodeId}</bdi>
                  <span className={adminClass('cwg-node-sep')} aria-hidden="true">
                    ·
                  </span>
                  <span>
                    {t('pairing.actorId')}: {actorId}
                    {endpoint && (
                      <>
                        <span className={adminClass('cwg-node-sep')} aria-hidden="true">
                          {' '}
                          ·{' '}
                        </span>
                        {t('pairing.endpoint')}: <bdi>{endpoint}</bdi>
                      </>
                    )}
                  </span>
                </p>
              </div>
            </div>
            <div className={adminClass('cwg-node-actions')}>
              {nodeActions}
              <CopyButton
                size="sm"
                variant="outline"
                value={nodeId}
                label={t('governance.copyId')}
                copiedLabel={t('copy.copied')}
                failedLabel={t('copy.failed')}
                onCopied={() => {
                  setCopyFailed(false)
                  notify({ message: t('governance.copiedId') })
                }}
                onError={() => setCopyFailed(true)}
              />
              <CopyButton
                size="sm"
                variant="outline"
                value={pairingCode}
                disabled={!pairingCode}
                label={t('governance.copyCode')}
                copiedLabel={t('copy.copied')}
                failedLabel={t('copy.failed')}
                onCopied={() => {
                  setCopyFailed(false)
                  notify({ message: t('governance.copiedCode') })
                }}
                onError={() => setCopyFailed(true)}
              />
            </div>
          </header>
          {copyFailed && (
            <p className={adminClass('cwg-copy-error')} role="status">
              {t('governance.copyFailed')}
            </p>
          )}
        </section>
        {section === 'identity' && identity}
        {section === 'hosted' && <div className={adminClass('cwg-stack')}>{hosted}</div>}
        {section === 'relay' && <div className={adminClass('cwg-stack')}>{relay}</div>}
        {section === 'security' && <div className={adminClass('cwg-stack')}>{security}</div>}
      </div>
    </div>
  )
}
