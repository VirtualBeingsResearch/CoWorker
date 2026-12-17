/*
 * The account and the node it is on: who the account is, how it signs in,
 * which devices are mounted for it, what kind of host this is, and — where
 * the Space is the account's to move — its moves.
 *
 * What is shown is what the host answers about the account that is asking.
 * Nothing here reaches another account's devices, tokens or logins.
 */
import { pwClass } from '../classes.js'
import { useState, type FormEvent } from 'react'
import { useTr, type Translate } from '../../i18n.js'

import type {
  DeviceView,
  HostCapabilities,
  HostInviteView,
  IdentityView,
  MigrationView,
  SpaceView,
} from '../types.js'
import type { PlatformApi } from '../adapter.js'
import { agoOf } from '../models.js'
import { Avatar, Button, Tag, EmptyState, Field, Skeleton } from '../../primitives/index.js'
import { Failure } from '../ui/controls.js'
import { Out as OutMark } from '../../icons/index.js'
import { Markdown } from '../ui/Markdown.js'
import { AddAccount, PageHead } from '../ui/shell.js'
import { useLoad, useSurface } from '../surface.js'
import type { Locale } from '../types.js'

export function Settings() {
  const tr = useTr()
  const {
    client: defaultClient,
    me,
    space,
    capabilities,
    mode,
    locale,
    setLocale,
    session,
    accounts,
    settingsTab: tab,
  } = useSurface()
  const [adding, setAdding] = useState(false)
  const [selected, setSelected] = useState('')
  const current = accounts?.find(selected) ?? accounts?.inSpace(space?.space_id) ?? accounts?.home()
  const client = current?.client ?? defaultClient
  const key = current?.id ?? 'page'
  const local = !current || current === accounts?.home()
  const [failure, setFailure] = useState<string | null>(null)
  const again = useLoad('me', `me:${key}`, () => client.me())
  const host = useLoad('me', `capabilities:${key}`, () => client.capabilities())
  const view = again.status === 'ready' ? again.data : (current?.me ?? me)
  const kind =
    host.status === 'ready' ? (host.data as HostCapabilities) : local ? capabilities : null

  const signOut = (): void => {
    if (!session) return
    session.signOut().catch((error: unknown) => setFailure(String(error)))
  }
  const signInAgain = (): void => {
    if (!session) return
    session.signInAgain().catch((error: unknown) => setFailure(String(error)))
  }

  return (
    <div className={pwClass('pw-page pw-page-wide')} data-pw-page="settings">
      <PageHead
        crumbs={[{ label: tr('platform.ui.nav.settings') }]}
        right={
          <>
            {accounts && accounts.all().length > 1 ? (
              <select
                className={pwClass('pw-select')}
                data-pw-settings-account
                aria-label={tr('platform.ui.context.account')}
                value={key}
                onChange={(event) => {
                  setSelected(event.target.value)
                  setFailure(null)
                }}
              >
                {accounts.all().map((one) => (
                  <option key={one.id} value={one.id} disabled={!one.me || one.state !== 'live'}>
                    {one.me ? `${one.me.account.handle}@${one.me.account.home_domain}` : one.origin}
                  </option>
                ))}
              </select>
            ) : (
              <span
                className={pwClass('pw-account-chip')}
                data-pw-account={view.account.account_id}
              >
                <Avatar name={view.account.display_name} id={view.account.account_id} size={20} />
                {view.account.handle}@{view.account.home_domain}
              </span>
            )}
            {/* Where several accounts can be held, another platform is added from the list of Spaces; this is the same host, signed in to again. */}
            {session && !accounts && (
              <Button size="sm" variant="outline" data-pw-add-account onClick={signInAgain}>
                {tr('platform.ui.space.addAccount')}
              </Button>
            )}
            <select
              className={pwClass('pw-select')}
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
      {adding && <AddAccount close={() => setAdding(false)} />}
      <div className={pwClass('pw-settings')}>
        <div className={pwClass('pw-settings-body')} key={key}>
          {host.status === 'failed' && <Failure failure={host.failure} again={host.again} />}
          {again.status === 'failed' && <Failure failure={again.failure} again={again.again} />}
          {tab === 'profile' && (
            <>
              <section className={pwClass('pw-card-block')} data-pw-settings="profile">
                <div className={pwClass('pw-profile')} data-cw-profile>
                  <Avatar name={view.account.display_name} id={view.account.account_id} size={56} />
                  <div>
                    <h2 className={pwClass('pw-title pw-title-sm')}>{view.account.display_name}</h2>
                    <p className={pwClass('pw-muted')}>
                      {view.account.handle} · {view.account.home_domain} ·{' '}
                      {view.account.home_platform_node_id ?? ''}
                    </p>
                    <p className={pwClass('pw-muted')} data-pw-account-status>
                      {view.account.status === 'active'
                        ? tr('platform.ui.settings.active')
                        : view.account.status}
                    </p>
                  </div>
                </div>
              </section>
              {/* Every platform the page is connected on. One whose session ran out is signed in to again by itself; another platform is forgotten by itself. */}
              {accounts && (
                <section className={pwClass('pw-card-block')} data-pw-settings="platforms">
                  <div className={pwClass('pw-form-row')}>
                    <h3>{tr('platform.ui.account.platforms')}</h3>
                    <Button size="sm" onClick={() => setAdding(true)}>
                      {tr('platform.ui.space.addAccount')}
                    </Button>
                  </div>
                  <ul className={pwClass('pw-people')}>
                    {accounts.all().map((one) => (
                      <li key={one.id} className={pwClass('pw-person')} data-pw-connected={one.id}>
                        <span className={pwClass('pw-person-name')}>
                          {one.me
                            ? `${one.me.account.handle}@${one.me.account.home_domain}`
                            : one.origin}
                        </span>
                        <span className={pwClass('pw-muted')}>
                          {one.source === 'desktop' ? tr('platform.ui.account.local') : one.origin}
                        </span>
                        {one.state === 'expired' && (
                          <Tag tone="warning">{tr('platform.ui.account.expired')}</Tag>
                        )}
                        {one.state === 'failed' && (
                          <Tag tone="warning">{tr('platform.ui.account.unreachable')}</Tag>
                        )}
                        {(one.state === 'expired' || one.state === 'failed') &&
                          one.session.signInAgain && (
                            <Button
                              size="sm"
                              variant="outline"
                              data-pw-account-again
                              onClick={() => void accounts.signInAgain(one.id)}
                            >
                              {tr('platform.ui.account.signInAgain')}
                            </Button>
                          )}
                        {one.source === 'remote' && (
                          <Button
                            size="sm"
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
              <section className={pwClass('pw-card-block')}>
                <h3>{tr('platform.ui.settings.identities')}</h3>
                {again.status === 'loading' && <Skeleton rows={2} />}
                {view.identities.length === 0 && (
                  <p className={pwClass('pw-muted')}>{tr('platform.ui.settings.noIdentities')}</p>
                )}
                <ul className={pwClass('pw-people')}>
                  {view.identities.map((identity: IdentityView) => (
                    <li
                      key={identity.identity_id}
                      className={pwClass('pw-person')}
                      data-pw-identity={identity.identity_id}
                    >
                      <span className={pwClass('pw-person-name')}>
                        {identity.verified_email ?? identity.subject}
                      </span>
                      <span className={pwClass('pw-muted')}>{identity.issuer}</span>
                      <Tag tone={identity.email_verified ? 'success' : 'warning'}>
                        {identity.email_verified
                          ? tr('platform.ui.settings.verified')
                          : tr('platform.ui.settings.unverified')}
                      </Tag>
                    </li>
                  ))}
                </ul>
              </section>
              <section className={pwClass('pw-card-block')}>
                <h3>{tr('platform.ui.settings.host')}</h3>
                {kind && (
                  <dl className={pwClass('pw-facts')}>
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
            <section className={pwClass('pw-card-block')} data-pw-settings="devices">
              <h3>{tr('platform.ui.settings.devices')}</h3>
              <Markdown text={tr('platform.ui.settings.devicesWhy')} bare />
              {again.status === 'loading' && <Skeleton rows={3} />}
              {view.devices.length === 0 && (
                <EmptyState message={tr('platform.ui.settings.noDevices')} />
              )}
              {view.devices.length > 0 && (
                <table className={pwClass('pw-table')}>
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
                        <td className={pwClass('pw-muted')} title={device.device_id}>
                          {device.device_id.slice(0, 12)}…
                        </td>
                        <td className={pwClass('pw-muted')}>
                          {agoOf(device.last_seen_at, Date.now(), agoWords(tr))}
                        </td>
                        <td>
                          <Tag tone="success">{tr('platform.ui.settings.mounted')}</Tag>
                        </td>
                        <td>
                          <Button
                            size="sm"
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
            <>
              <section className={pwClass('pw-card-block')} data-pw-settings="security">
                <h3>{tr('platform.ui.settings.security')}</h3>
                <Markdown
                  text={tr(
                    local && mode === 'desktop'
                      ? 'platform.ui.settings.securityDesktop'
                      : 'platform.ui.settings.securityWeb',
                  )}
                  bare
                />
                {session && local && (
                  <div className={pwClass('pw-form-row')}>
                    <Button variant="danger" size="sm" data-pw-sign-out onClick={signOut}>
                      <OutMark /> {tr('platform.ui.settings.signOut')}
                    </Button>
                    <Button size="sm" variant="outline" data-pw-sign-again onClick={signInAgain}>
                      {tr('platform.ui.settings.signInAgain')}
                    </Button>
                  </div>
                )}
              </section>
              {kind?.kind !== 'desktop' && (
                <LocalPasswordCard
                  client={client}
                  hasPassword={Boolean(view.has_local_password)}
                  onUpdated={() => again.again()}
                />
              )}
              {kind?.host_admin_available && view.account.host_role === 'admin' && (
                <HostInvitesCard client={client} hostKey={key} spaces={view.spaces} />
              )}
            </>
          )}
          {tab === 'moves' && <Moves spaces={view.spaces} account={current} />}
          {failure && (
            <p className={pwClass('pw-error')} role="alert">
              {failure}
            </p>
          )}
        </div>
      </div>
    </div>
  )
}

/** Every Space of the account on this host, and how each one stands as far as a move goes. */
function Moves({
  spaces,
  account,
}: {
  spaces: SpaceView[]
  account?: import('../adapter.js').PlatformAccount
}) {
  const tr = useTr()
  const { client: platform, go, accounts } = useSurface()
  const client = account?.client ?? platform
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
    <section className={pwClass('pw-card-block')} data-pw-settings="moves">
      <h3>{tr('platform.ui.migration.title')}</h3>
      <Markdown text={tr('platform.ui.migration.what')} bare />
      {states.status === 'loading' && <Skeleton rows={3} />}
      {mine.length === 0 && (
        <p className={pwClass('pw-muted')}>{tr('platform.ui.migration.none')}</p>
      )}
      <ul className={pwClass('pw-notices')}>
        {spaces.map((space) => {
          const state = states.status === 'ready' ? states.data[space.space_id] : undefined
          return (
            <li key={space.space_id} className={pwClass('pw-notice')} data-pw-move={space.space_id}>
              <Avatar name={space.name} id={space.space_id} />
              <span className={pwClass('pw-notice-body')} data-cw-notice-body>
                <span className={pwClass('pw-notice-title')}>{space.name}</span>
                <span className={pwClass('pw-muted pw-notice-meta')}>
                  {tr('platform.ui.trust.host', { domain: space.host_domain })} ·{' '}
                  {tr(`platform.ui.role.${space.role}`)}
                </span>
              </span>
              <span className={pwClass('pw-notice-actions')}>
                <Tag
                  tone={
                    state?.state === 'gone'
                      ? 'warning'
                      : state?.state === 'leaving'
                        ? 'warning'
                        : space.moving?.state === 'gone'
                          ? 'warning'
                          : 'success'
                  }
                >
                  {state?.state
                    ? tr(`platform.ui.migration.state.${state.state}`)
                    : space.moving
                      ? tr(`platform.ui.migration.state.${space.moving.state}`)
                      : tr('platform.ui.migration.state.here')}
                </Tag>
                {(space.role === 'owner' || state?.state === 'gone') && (
                  <Button
                    size="sm"
                    variant="primary"
                    data-pw-migrate={space.space_id}
                    onClick={() => {
                      if (account) accounts?.select(space.space_id, account)
                      go({ view: 'migration', space_id: space.space_id })
                    }}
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

const agoWords = (tr: Translate) => ({
  justNow: tr('platform.ui.time.justNow'),
  minutesAgo: tr('platform.ui.time.minutesAgo'),
  hoursAgo: tr('platform.ui.time.hoursAgo'),
  daysAgo: tr('platform.ui.time.daysAgo'),
  on: tr('platform.ui.time.on'),
})

function LocalPasswordCard({
  client,
  hasPassword,
  onUpdated,
}: {
  client: PlatformApi
  hasPassword: boolean
  onUpdated: () => void
}) {
  const tr = useTr()
  const [currentPassword, setCurrentPassword] = useState('')
  const [newPassword, setNewPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    setNotice(null)
    setError(null)
    if (newPassword.length < 10) {
      setError(tr('platform.ui.settings.passwordTooShort'))
      return
    }
    if (newPassword !== confirmPassword) {
      setError(tr('platform.ui.settings.passwordMismatch'))
      return
    }
    setBusy(true)
    try {
      await client.setPassword({
        ...(hasPassword ? { current_password: currentPassword } : {}),
        new_password: newPassword,
      })
      setCurrentPassword('')
      setNewPassword('')
      setConfirmPassword('')
      setNotice(tr('platform.ui.settings.passwordSaved'))
      onUpdated()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className={pwClass('pw-card-block pw-card-framed')} data-pw-settings="password">
      <header className={pwClass('pw-card-head')}>
        <div>
          <h3>{tr('platform.ui.settings.passwordTitle')}</h3>
          <p className={pwClass('pw-muted pw-small')}>
            {tr(
              hasPassword
                ? 'platform.ui.settings.passwordHintChange'
                : 'platform.ui.settings.passwordHintSet',
            )}
          </p>
        </div>
        <Tag tone={hasPassword ? 'success' : 'neutral'}>
          {tr(
            hasPassword
              ? 'platform.ui.settings.passwordEnabled'
              : 'platform.ui.settings.passwordNotSet',
          )}
        </Tag>
      </header>
      <form
        className={pwClass('pw-card-content pw-stack')}
        onSubmit={(event) => void submit(event)}
      >
        <div className={pwClass('pw-password-grid')}>
          {hasPassword && (
            <Field label={tr('platform.ui.settings.passwordCurrent')}>
              {(a11y) => (
                <input
                  {...a11y}
                  className={pwClass('pw-input')}
                  type="password"
                  autoComplete="current-password"
                  value={currentPassword}
                  onChange={(event) => setCurrentPassword(event.target.value)}
                  required
                />
              )}
            </Field>
          )}
          <Field label={tr('platform.ui.settings.passwordNew')}>
            {(a11y) => (
              <input
                {...a11y}
                className={pwClass('pw-input')}
                type="password"
                autoComplete="new-password"
                minLength={10}
                maxLength={128}
                value={newPassword}
                onChange={(event) => setNewPassword(event.target.value)}
                required
              />
            )}
          </Field>
          <Field label={tr('platform.ui.settings.passwordConfirm')}>
            {(a11y) => (
              <input
                {...a11y}
                className={pwClass('pw-input')}
                type="password"
                autoComplete="new-password"
                minLength={10}
                maxLength={128}
                value={confirmPassword}
                onChange={(event) => setConfirmPassword(event.target.value)}
                required
              />
            )}
          </Field>
          <div className={pwClass('pw-grid-action')}>
            <Button type="submit" variant="primary" disabled={busy}>
              {tr('platform.ui.settings.passwordSave')}
            </Button>
          </div>
        </div>
        {notice && <p className={pwClass('pw-muted pw-small')}>{notice}</p>}
        {error && (
          <p className={pwClass('pw-error')} role="alert">
            {error}
          </p>
        )}
      </form>
    </section>
  )
}

function inviteState(
  tr: Translate,
  invite: HostInviteView,
): { label: string; tone: 'success' | 'warning' | 'neutral' } {
  if (invite.revoked_at)
    return { label: tr('platform.ui.settings.inviteStatusRevoked'), tone: 'neutral' }
  if (invite.used_count >= invite.max_uses)
    return { label: tr('platform.ui.settings.inviteStatusExhausted'), tone: 'neutral' }
  if (invite.expires_at && invite.expires_at <= new Date().toISOString())
    return { label: tr('platform.ui.settings.inviteStatusExpired'), tone: 'warning' }
  return { label: tr('platform.ui.settings.inviteStatusActive'), tone: 'success' }
}

function HostInvitesCard({
  client,
  hostKey,
  spaces,
}: {
  client: PlatformApi
  hostKey: string
  spaces: readonly SpaceView[]
}) {
  const tr = useTr()
  const loaded = useLoad('me', `invites:${hostKey}`, () => client.listInvites())
  const [note, setNote] = useState('')
  const [hostRole, setHostRole] = useState<'member' | 'admin'>('member')
  const [spaceId, setSpaceId] = useState('')
  const [maxUses, setMaxUses] = useState(1)
  const [busy, setBusy] = useState(false)
  const [createdUrl, setCreatedUrl] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const adminSpaces = spaces.filter((s) => s.role === 'owner' || s.role === 'admin')

  const create = async (event: FormEvent) => {
    event.preventDefault()
    setBusy(true)
    setError(null)
    setCopied(false)
    try {
      const res = await client.createInvite({
        host_role: hostRole,
        ...(note.trim() ? { note: note.trim() } : {}),
        ...(spaceId ? { space_id: spaceId, space_role: 'member' } : {}),
        max_uses: maxUses,
      })
      setCreatedUrl(res.invite_url)
      setNote('')
      loaded.again()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const copyUrl = async () => {
    if (!createdUrl) return
    try {
      await navigator.clipboard.writeText(createdUrl)
      setCopied(true)
    } catch {
      setCopied(false)
    }
  }

  const invites = loaded.status === 'ready' ? loaded.data.invites : []

  return (
    <section className={pwClass('pw-card-block pw-card-framed')} data-pw-settings="invites">
      <header className={pwClass('pw-card-head')}>
        <div>
          <h3>{tr('platform.ui.settings.invitesTitle')}</h3>
          <p className={pwClass('pw-muted pw-small')}>{tr('platform.ui.settings.invitesHint')}</p>
        </div>
        <Tag>{tr('platform.ui.settings.invitesAdminOnly')}</Tag>
      </header>
      <div className={pwClass('pw-card-content pw-stack')}>
        <form className={pwClass('pw-invite-grid')} onSubmit={(event) => void create(event)}>
          <Field label={tr('platform.ui.settings.inviteRole')}>
            {(a11y) => (
              <select
                {...a11y}
                className={pwClass('pw-select')}
                value={hostRole}
                onChange={(event) => setHostRole(event.target.value as 'member' | 'admin')}
              >
                <option value="member">{tr('platform.ui.settings.inviteRoleMember')}</option>
                <option value="admin">{tr('platform.ui.settings.inviteRoleAdmin')}</option>
              </select>
            )}
          </Field>
          {adminSpaces.length > 0 && (
            <Field label={tr('platform.ui.settings.inviteSpace')}>
              {(a11y) => (
                <select
                  {...a11y}
                  className={pwClass('pw-select')}
                  value={spaceId}
                  onChange={(event) => setSpaceId(event.target.value)}
                >
                  <option value="">{tr('platform.ui.settings.inviteSpaceNone')}</option>
                  {adminSpaces.map((one) => (
                    <option key={one.space_id} value={one.space_id}>
                      {one.name}
                    </option>
                  ))}
                </select>
              )}
            </Field>
          )}
          <Field label={tr('platform.ui.settings.inviteMaxUses')}>
            {(a11y) => (
              <input
                {...a11y}
                className={pwClass('pw-input')}
                type="number"
                min={1}
                max={100}
                value={maxUses}
                onChange={(event) => setMaxUses(Math.max(1, Number(event.target.value) || 1))}
              />
            )}
          </Field>
          <Field label={tr('platform.ui.settings.inviteNote')}>
            {(a11y) => (
              <input
                {...a11y}
                className={pwClass('pw-input')}
                maxLength={120}
                value={note}
                onChange={(event) => setNote(event.target.value)}
              />
            )}
          </Field>
          <div className={pwClass('pw-grid-action')}>
            <Button type="submit" variant="primary" disabled={busy} data-pw-create-invite>
              {tr('platform.ui.settings.inviteCreate')}
            </Button>
          </div>
        </form>
        {createdUrl && (
          <div className={pwClass('pw-invite-banner')} data-pw-created-invite>
            <div className={pwClass('pw-invite-banner-copy')}>
              <span className={pwClass('pw-small pw-muted')}>
                {tr('platform.ui.settings.inviteOnceNotice')}
              </span>
              <input
                className={pwClass('pw-input pw-invite-url')}
                readOnly
                value={createdUrl}
                onFocus={(e) => e.target.select()}
              />
            </div>
            <Button type="button" variant="primary" size="sm" onClick={() => void copyUrl()}>
              {tr(copied ? 'platform.ui.settings.inviteCopied' : 'platform.ui.settings.inviteCopy')}
            </Button>
          </div>
        )}
        {error && (
          <p className={pwClass('pw-error')} role="alert">
            {error}
          </p>
        )}
        {loaded.status === 'loading' && <Skeleton rows={2} />}
        {loaded.status === 'ready' && invites.length === 0 && (
          <p className={pwClass('pw-muted pw-small')}>{tr('platform.ui.settings.inviteEmpty')}</p>
        )}
        {invites.length > 0 && (
          <ul className={pwClass('pw-invite-list')}>
            {invites.map((invite) => {
              const st = inviteState(tr, invite)
              const active =
                !invite.revoked_at &&
                invite.used_count < invite.max_uses &&
                (!invite.expires_at || invite.expires_at > new Date().toISOString())
              return (
                <li
                  key={invite.invite_id}
                  className={pwClass('pw-invite-row')}
                  data-pw-invite={invite.invite_id}
                >
                  <div className={pwClass('pw-invite-meta')}>
                    <Tag tone={invite.host_role === 'admin' ? 'accent' : 'neutral'}>
                      {tr(
                        invite.host_role === 'admin'
                          ? 'platform.ui.settings.inviteRoleAdmin'
                          : 'platform.ui.settings.inviteRoleMember',
                      )}
                    </Tag>
                    <span className={pwClass('pw-person-name')}>
                      {invite.note ||
                        tr(
                          invite.host_role === 'admin'
                            ? 'platform.ui.settings.inviteRoleAdmin'
                            : 'platform.ui.settings.inviteRoleMember',
                        )}
                    </span>
                    <span className={pwClass('pw-muted pw-small')}>
                      {tr('platform.ui.settings.inviteUsage', {
                        used: String(invite.used_count),
                        max: String(invite.max_uses),
                      })}
                    </span>
                    <Tag tone={st.tone}>{st.label}</Tag>
                  </div>
                  {active && (
                    <Button
                      size="sm"
                      variant="danger"
                      onClick={() =>
                        client
                          .revokeInvite(invite.invite_id)
                          .then(() => loaded.again())
                          .catch((err: unknown) => setError(String(err)))
                      }
                    >
                      {tr('platform.ui.settings.inviteRevoke')}
                    </Button>
                  )}
                </li>
              )
            })}
          </ul>
        )}
      </div>
    </section>
  )
}
