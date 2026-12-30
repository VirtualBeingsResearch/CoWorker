import { ac } from './adminStyles'
import sharedStyles from '../shared.module.css'
import { useState, type FormEvent } from 'react'
import { ChevronRight } from 'lucide-react'
import { AdminLanguageSwitch, useAdminI18n } from '../i18n/admin'
import { Button, SecretInput } from '@coworker/ui/primitives'
import { clearAdminToken, persistAdminToken } from '../lib/adminToken'
import {
  ADMIN_CREDENTIAL_USERNAME,
  ADMIN_PASSWORD_AUTOCOMPLETE,
  ADMIN_USERNAME_AUTOCOMPLETE,
} from '../lib/browserCredentials'
import { api } from './primitives'

export type AdminIdentity = { name: string; confirmation_name: string }

export function AdminLoading({ message }: { message: string }) {
  return (
    <>
      <AdminLanguageSwitch
        className={ac('admin-local-preferences admin-language-toggle-floating')}
        switchClassName={ac('web-theme-switch')}
        languageClassName={ac('admin-language-toggle')}
      />
      <main className={ac('admin-login')}>
        <div className={ac('state-box')}>
          <span className={ac('state-pulse')}>
            <i />
            <i />
            <i />
          </span>
          <span>{message}</span>
        </div>
      </main>
    </>
  )
}

export function AdminLogin({ onReady }: { onReady: (identity: AdminIdentity) => void }) {
  const { t, tr } = useAdminI18n()
  const [token, setToken] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    setBusy(true)
    setError('')
    persistAdminToken(token)
    try {
      const result = await api<AdminIdentity>('/api/admin/session/verify', { method: 'POST' })
      onReady(result)
    } catch (e) {
      clearAdminToken()
      setError(e instanceof Error ? e.message : t('shell.verification_failed'))
    } finally {
      setBusy(false)
    }
  }
  return (
    <main className={ac('admin-login')}>
      <AdminLanguageSwitch
        className={ac('admin-local-preferences admin-language-toggle-floating')}
        switchClassName={ac('web-theme-switch')}
        languageClassName={ac('admin-language-toggle')}
      />
      <section className={ac('login-card')} aria-labelledby="admin-login-title">
        <div className={ac('login-brand-mark')}>
          <img src="/favicon.png" alt="" />
        </div>
        <h1 id="admin-login-title">{tr('web.hub.sign_in')}</h1>
        <p className={ac('login-copy')}>{tr('web.hub.login_description')}</p>
        <form onSubmit={submit}>
          <input
            className={sharedStyles['credential-username']}
            type="text"
            name="username"
            value={ADMIN_CREDENTIAL_USERNAME}
            autoComplete={ADMIN_USERNAME_AUTOCOMPLETE}
            readOnly
            tabIndex={-1}
            aria-hidden="true"
          />
          <label htmlFor="admin-token">
            <span>{t('shell.administrator_token')}</span>
            <SecretInput
              id="admin-token"
              autoFocus
              name="password"
              value={token}
              onChange={(e) => setToken(e.target.value)}
              placeholder={t('shell.enter_admin_token')}
              autoComplete={ADMIN_PASSWORD_AUTOCOMPLETE}
              showLabel={t('shell.show_admin_token')}
              hideLabel={t('shell.hide_admin_token')}
            />
          </label>
          {error && (
            <p className={ac('form-error')} role="alert">
              {error}
            </p>
          )}
          <Button
            className={ac('login-submit')}
            type="submit"
            variant="primary"
            disabled={!token || busy}
          >
            {busy ? t('shell.confirming') : t('shell.verify_and_enter')}
            <ChevronRight size={14} aria-hidden="true" />
          </Button>
        </form>
        <footer className={ac('login-footnote')}>
          <span>
            <i aria-hidden="true" />
            {t('shell.local_supervision_session')} · {t('shell.sleeps_after_you_close_the_page')}
          </span>
          <a href="/">{t('shell.back_to_lifeform_home')} ↗</a>
        </footer>
      </section>
    </main>
  )
}
