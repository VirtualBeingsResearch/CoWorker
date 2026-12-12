/*
 * The account and the node it is on: who the account is, how it signs in,
 * which devices are mounted for it, what kind of host this is, and — where
 * the Space is the account's to move — its moves.
 *
 * What is shown is what the host answers about the account that is asking.
 * Nothing here reaches another account's devices, tokens or logins.
 */
import { useState } from 'react'
import { tr } from '../strings.js'
import type {
  DeviceView,
  HostCapabilities,
  IdentityView,
  MigrationView,
  SpaceView,
} from '../types.js'
import { agoOf } from '../models.js'
import { Avatar, Button, Chip, Empty, Skeleton } from '../ui/atoms.js'
import { Out as OutMark } from '../ui/icons.js'
import { Markdown } from '../ui/Markdown.js'
import { PageHead } from '../ui/shell.js'
import { useLoad, useSurface } from '../ui/surface.js'
import type { Locale } from '../strings.js'

type Tab = 'profile' | 'devices' | 'security' | 'moves'

export function Settings() {
  const {
    client,
    me,
    capabilities,
    mode,
    go,
    locale,
    setLocale,
    session,
    accounts,
    openNodeSettings,
    tr: say,
  } = useSurface()
  const [tab, setTab] = useState<Tab>('profile')
  const [failure, setFailure] = useState<string | null>(null)
  const again = useLoad('me', 'me', () => client.me())
  const host = useLoad('me', 'capabilities', () => client.capabilities())
  const view = again.status === 'ready' ? again.data : me
  const kind = host.status === 'ready' ? (host.data as HostCapabilities) : capabilities

  const signOut = (): void => {
    if (!session) return
    session.signOut().catch((error: unknown) => setFailure(String(error)))
  }
  const signInAgain = (): void => {
    if (!session) return
    session.signInAgain().catch((error: unknown) => setFailure(String(error)))
  }

  return (
    <div className="pw-page" data-pw-page="settings">
      <PageHead
        crumbs={[{ label: tr('platform.ui.nav.settings') }]}
        right={
          <>
            <span className="pw-account-chip" data-pw-account={view.account.account_id}>
              <Avatar name={view.account.display_name} id={view.account.account_id} size={20} />
              {view.account.handle}@{view.account.home_domain}
            </span>
            {/* Where several accounts can be held, another platform is added from the list of Spaces; this is the same host, signed in to again. */}
            {session && !accounts && (
              <Button small variant="default" data-pw-add-account onClick={signInAgain}>
                {tr('platform.ui.space.addAccount')}
              </Button>
            )}
            <select
              className="pw-select"
              aria-label={tr('platform.ui.settings.language')}
              data-pw-locale
              value={locale}
              onChange={(event) => setLocale(event.target.value as Locale)}
            >
              <option value="zh-CN">中文</option>
              <option value="en">English</option>
            </select>
          </>
        }
      />
      <div className="pw-settings">
        <nav className="pw-settings-nav" aria-label={tr('platform.ui.nav.settings')}>
          <p className="pw-group-label">{tr('platform.ui.settings.groupAccount')}</p>
          {(['profile', 'devices', 'security'] as const).map((one) => (
            <button
              key={one}
              type="button"
              className={`pw-tree-row${tab === one ? ' is-on' : ''}`}
              aria-current={tab === one ? 'page' : undefined}
              data-pw-settings-tab={one}
              onClick={() => setTab(one)}
            >
              {say(`platform.ui.settings.tab.${one}`)}
            </button>
          ))}
          <p className="pw-group-label">
            {tr('platform.ui.settings.groupNode', {
              node: view.account.home_platform_node_id ?? view.account.home_domain,
            })}
          </p>
          <button
            type="button"
            className={`pw-tree-row${tab === 'moves' ? ' is-on' : ''}`}
            aria-current={tab === 'moves' ? 'page' : undefined}
            data-pw-settings-tab="moves"
            onClick={() => setTab('moves')}
          >
            {tr('platform.ui.settings.tab.moves')}
          </button>
          {openNodeSettings && (
            <button
              type="button"
              className="pw-tree-row"
              data-pw-node-settings
              onClick={openNodeSettings}
            >
              {tr('platform.ui.settings.nodeOperations')}
            </button>
          )}
          <button
            type="button"
            className="pw-tree-row"
            data-pw-back
            onClick={() => go({ view: 'overview' })}
          >
            ← {tr('platform.ui.settings.back')}
          </button>
        </nav>
        <div className="pw-settings-body">
          {tab === 'profile' && (
            <>
              <section className="pw-card-block" data-pw-settings="profile">
                <div className="pw-profile">
                  <Avatar name={view.account.display_name} id={view.account.account_id} size={56} />
                  <div>
                    <h2 className="pw-title pw-title-sm">{view.account.display_name}</h2>
                    <p className="pw-muted">
                      {view.account.handle} · {view.account.home_domain} ·{' '}
                      {view.account.home_platform_node_id ?? ''}
                    </p>
                    <p className="pw-muted" data-pw-account-status>
                      {view.account.status === 'active'
                        ? tr('platform.ui.settings.active')
                        : view.account.status}
                    </p>
                  </div>
                </div>
              </section>
              {/* Every platform the page is connected on. One whose session ran out is signed in to again by itself; another platform is forgotten by itself. */}
              {accounts && (
                <section className="pw-card-block" data-pw-settings="platforms">
                  <h3>{tr('platform.ui.account.platforms')}</h3>
                  <ul className="pw-people">
                    {accounts.all().map((one) => (
                      <li key={one.id} className="pw-person" data-pw-connected={one.id}>
                        <span className="pw-person-name">
                          {one.me
                            ? `${one.me.account.handle}@${one.me.account.home_domain}`
                            : one.origin}
                        </span>
                        <span className="pw-muted">
                          {one.source === 'desktop' ? tr('platform.ui.account.local') : one.origin}
                        </span>
                        {one.state === 'expired' && (
                          <Chip tone="warn">{tr('platform.ui.account.expired')}</Chip>
                        )}
                        {one.state === 'failed' && (
                          <Chip tone="warn">{tr('platform.ui.account.unreachable')}</Chip>
                        )}
                        {(one.state === 'expired' || one.state === 'failed') &&
                          one.session.signInAgain && (
                            <Button
                              small
                              variant="default"
                              data-pw-account-again
                              onClick={() => void accounts.signInAgain(one.id)}
                            >
                              {tr('platform.ui.account.signInAgain')}
                            </Button>
                          )}
                        {one.source === 'remote' && (
                          <Button
                            small
                            variant="ghost"
                            data-pw-account-forget
                            onClick={() =>
                              void accounts
                                .disconnect(one.id)
                                .catch((error: unknown) => setFailure(String(error)))
                            }
                          >
                            {tr('platform.ui.account.forget')}
                          </Button>
                        )}
                      </li>
                    ))}
                  </ul>
                </section>
              )}
              <section className="pw-card-block">
                <h3>{tr('platform.ui.settings.identities')}</h3>
                {again.status === 'loading' && <Skeleton rows={2} />}
                {view.identities.length === 0 && (
                  <p className="pw-muted">{tr('platform.ui.settings.noIdentities')}</p>
                )}
                <ul className="pw-people">
                  {view.identities.map((identity: IdentityView) => (
                    <li
                      key={identity.identity_id}
                      className="pw-person"
                      data-pw-identity={identity.identity_id}
                    >
                      <span className="pw-person-name">
                        {identity.verified_email ?? identity.subject}
                      </span>
                      <span className="pw-muted">{identity.issuer}</span>
                      <Chip tone={identity.email_verified ? 'success' : 'warn'}>
                        {identity.email_verified
                          ? tr('platform.ui.settings.verified')
                          : tr('platform.ui.settings.unverified')}
                      </Chip>
                    </li>
                  ))}
                </ul>
              </section>
              <section className="pw-card-block">
                <h3>{tr('platform.ui.settings.host')}</h3>
                {kind && (
                  <dl className="pw-facts">
                    <dt>{tr('platform.ui.settings.hostKind')}</dt>
                    <dd>{tr(`platform.ui.host.${kind.kind}`)}</dd>
                    <dt>{tr('platform.ui.settings.storage')}</dt>
                    <dd>
                      {kind.storage.dialect} · {kind.storage.blob}
                    </dd>
                    <dt>{tr('platform.ui.settings.limits')}</dt>
                    <dd>
                      {tr('platform.ui.settings.maxFile', {
                        size: String(Math.floor(kind.limits.maxFileBytes / 1024 / 1024)),
                      })}
                    </dd>
                    <dt>{tr('platform.ui.settings.signIn')}</dt>
                    <dd>
                      {kind.oauth_issuer === null
                        ? tr('platform.ui.settings.sessionToken')
                        : tr('platform.ui.settings.publicClient')}
                    </dd>
                  </dl>
                )}
              </section>
            </>
          )}
          {tab === 'devices' && (
            <section className="pw-card-block" data-pw-settings="devices">
              <h3>{tr('platform.ui.settings.devices')}</h3>
              <Markdown text={tr('platform.ui.settings.devicesWhy')} bare />
              {again.status === 'loading' && <Skeleton rows={3} />}
              {view.devices.length === 0 && <Empty title={tr('platform.ui.settings.noDevices')} />}
              {view.devices.length > 0 && (
                <table className="pw-table">
                  <thead>
                    <tr>
                      <th>{tr('platform.ui.settings.deviceName')}</th>
                      <th>{tr('platform.ui.settings.deviceId')}</th>
                      <th>{tr('platform.ui.settings.deviceSeen')}</th>
                      <th>{tr('platform.ui.settings.deviceState')}</th>
                      <th>{tr('platform.ui.drive.actions')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {view.devices.map((device: DeviceView) => (
                      <tr key={device.device_id} data-pw-device={device.device_id}>
                        <td>{device.name ?? device.platform ?? device.device_id}</td>
                        <td className="pw-muted" title={device.device_id}>
                          {device.device_id.slice(0, 12)}…
                        </td>
                        <td className="pw-muted">
                          {agoOf(device.last_seen_at, Date.now(), agoWords())}
                        </td>
                        <td>
                          <Chip tone="success">{tr('platform.ui.settings.mounted')}</Chip>
                        </td>
                        <td>
                          <Button
                            small
                            variant="danger"
                            data-pw-revoke={device.device_id}
                            onClick={() =>
                              client
                                .revokeDevice(device.device_id)
                                .then(() => again.again())
                                .catch((error: unknown) => setFailure(String(error)))
                            }
                          >
                            {tr('platform.ui.settings.revoke')}
                          </Button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </section>
          )}
          {tab === 'security' && (
            <section className="pw-card-block" data-pw-settings="security">
              <h3>{tr('platform.ui.settings.security')}</h3>
              <Markdown
                text={tr(
                  mode === 'desktop'
                    ? 'platform.ui.settings.securityDesktop'
                    : 'platform.ui.settings.securityWeb',
                )}
                bare
              />
              {session && (
                <div className="pw-form-row">
                  <Button variant="danger" small data-pw-sign-out onClick={signOut}>
                    <OutMark /> {tr('platform.ui.settings.signOut')}
                  </Button>
                  <Button small variant="default" data-pw-sign-again onClick={signInAgain}>
                    {tr('platform.ui.settings.signInAgain')}
                  </Button>
                </div>
              )}
            </section>
          )}
          {tab === 'moves' && <Moves spaces={view.spaces} />}
          {failure && (
            <p className="pw-error" role="alert">
              {failure}
            </p>
          )}
        </div>
      </div>
    </div>
  )
}

/** Every Space of the account on this host, and how each one stands as far as a move goes. */
function Moves({ spaces }: { spaces: SpaceView[] }) {
  const { client, go } = useSurface()
  const states = useLoad('me', 'moves', async () => {
    const out: Record<string, MigrationView | null> = {}
    await Promise.all(
      spaces.map((space) =>
        client
          .migration(space.space_id)
          .then((state) => {
            out[space.space_id] = state
          })
          .catch(() => {
            out[space.space_id] = null
          }),
      ),
    )
    return out
  })
  const mine = spaces.filter((space) => space.role === 'owner')
  return (
    <section className="pw-card-block" data-pw-settings="moves">
      <h3>{tr('platform.ui.migration.title')}</h3>
      <Markdown text={tr('platform.ui.migration.what')} bare />
      {states.status === 'loading' && <Skeleton rows={3} />}
      {mine.length === 0 && <p className="pw-muted">{tr('platform.ui.migration.none')}</p>}
      <ul className="pw-notices">
        {spaces.map((space) => {
          const state = states.status === 'ready' ? states.data[space.space_id] : undefined
          return (
            <li key={space.space_id} className="pw-notice" data-pw-move={space.space_id}>
              <Avatar name={space.name} id={space.space_id} />
              <span className="pw-notice-body">
                <span className="pw-notice-title">{space.name}</span>
                <span className="pw-muted pw-notice-meta">
                  {tr('platform.ui.trust.host', { domain: space.host_domain })} ·{' '}
                  {tr(`platform.ui.role.${space.role}`)}
                </span>
              </span>
              <span className="pw-notice-actions">
                <Chip
                  tone={
                    state?.state === 'gone'
                      ? 'warn'
                      : state?.state === 'leaving'
                        ? 'warn'
                        : space.moving?.state === 'gone'
                          ? 'warn'
                          : 'success'
                  }
                >
                  {state?.state
                    ? tr(`platform.ui.migration.state.${state.state}`)
                    : space.moving
                      ? tr(`platform.ui.migration.state.${space.moving.state}`)
                      : tr('platform.ui.migration.state.here')}
                </Chip>
                {(space.role === 'owner' || state?.state === 'gone') && (
                  <Button
                    small
                    variant="primary"
                    data-pw-migrate={space.space_id}
                    onClick={() => go({ view: 'migration', space_id: space.space_id })}
                  >
                    {tr('platform.ui.migration.open')}
                  </Button>
                )}
              </span>
            </li>
          )
        })}
      </ul>
    </section>
  )
}

const agoWords = () => ({
  justNow: tr('platform.ui.time.justNow'),
  minutesAgo: tr('platform.ui.time.minutesAgo'),
  hoursAgo: tr('platform.ui.time.hoursAgo'),
  daysAgo: tr('platform.ui.time.daysAgo'),
  on: tr('platform.ui.time.on'),
})
