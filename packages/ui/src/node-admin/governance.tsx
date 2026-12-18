import { adminClass } from './classes.js'
import { Button } from '../primitives/index.js'
import { useToast } from '../primitives/index.js'
import { useId, useRef, useState, type ReactNode } from 'react'
import { CopyIcon } from '../icons/index.js'
import type { Translate } from './model.js'
import { useOwnedSignal } from './model.js'

export type GovernanceSectionKey = 'identity' | 'hosted' | 'relay' | 'security'

const sections = [
  { key: 'identity', label: 'governance.identity' },
  { key: 'hosted', label: 'governance.hosted' },
  { key: 'relay', label: 'governance.relay' },
  { key: 'security', label: 'governance.security' },
] as const

/** The node & governance settings page: a local nav over the identity, hosted
    rooms, relay and key-backup sections, per the workspace design. */
export function GovernanceSettings({
  nodeId,
  actorId,
  endpoint,
  t,
  identity,
  hosted,
  relay,
  security,
}: {
  nodeId: string
  actorId: string
  endpoint: string
  t: Translate
  identity: ReactNode
  hosted: ReactNode
  relay: ReactNode
  security: ReactNode
}) {
  const title = useId()
  const [active, setActive] = useState<GovernanceSectionKey>('identity')
  const notify = useToast()
  const scope = useOwnedSignal()
  const copying = useRef(false)
  async function copyId() {
    const signal = scope.current?.signal
    if (!signal || copying.current) return
    copying.current = true
    try {
      await navigator.clipboard.writeText(nodeId)
      if (!signal.aborted) notify({ message: t('governance.copiedId') })
    } catch {
      if (!signal.aborted) notify({ message: t('governance.copyFailed') })
    } finally {
      copying.current = false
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
              aria-current={active === key ? 'page' : undefined}
              onClick={() => setActive(key)}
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
              <span className={adminClass('cwg-node-avatar')} aria-hidden="true">
                {Array.from(actorId.trim())[0]?.toUpperCase() ?? '•'}
              </span>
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
            <span className={adminClass('cwg-pill')} data-tone="success">
              {t('governance.online')}
            </span>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className={adminClass('cwg-chip')}
              onClick={() => void copyId()}
            >
              <CopyIcon />
              {t('governance.copyId')}
            </Button>
          </header>
        </section>
        {active === 'identity' && identity}
        {active === 'hosted' && <section className={adminClass('cwg-card')}>{hosted}</section>}
        {active === 'relay' && <section className={adminClass('cwg-card')}>{relay}</section>}
        {active === 'security' && <section className={adminClass('cwg-card')}>{security}</section>}
      </div>
    </div>
  )
}
