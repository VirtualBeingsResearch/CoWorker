import { useState, type FormEvent } from 'react'
import { ChevronRight, KeyRound } from 'lucide-react'
import { AdminLanguageSwitch, t, tr } from '../i18n/admin'
import { Button, Input } from '@coworker/ui/primitives'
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
      <AdminLanguageSwitch className="admin-language-toggle-floating" />
      <main className="admin-login">
        <div className="state-box">
          <span className="state-pulse">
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
      setError(e instanceof Error ? e.message : t('验证失败'))
    } finally {
      setBusy(false)
    }
  }
  return (
    <main className="admin-login">
      <AdminLanguageSwitch className="admin-language-toggle-floating" />
      <section className="login-card" aria-labelledby="admin-login-title">
        <div className="login-brand-mark">
          <img src="/favicon.png" alt="" />
        </div>
        <h1 id="admin-login-title">{tr('web.hub.sign_in')}</h1>
        <p className="login-copy">{tr('web.hub.login_description')}</p>
        <form onSubmit={submit}>
          <input
            className="credential-username"
            type="text"
            name="username"
            value={ADMIN_CREDENTIAL_USERNAME}
            autoComplete={ADMIN_USERNAME_AUTOCOMPLETE}
            readOnly
            tabIndex={-1}
            aria-hidden="true"
          />
          <label htmlFor="admin-token">
            <span>{t('管理员令牌')}</span>
            <div className="token-input">
              <KeyRound size={16} aria-hidden="true" />
              <Input
                id="admin-token"
                autoFocus
                type="password"
                name="password"
                value={token}
                onChange={(e) => setToken(e.target.value)}
                placeholder={t('输入 ADMIN__TOKEN')}
                autoComplete={ADMIN_PASSWORD_AUTOCOMPLETE}
              />
            </div>
          </label>
          {error && (
            <p className="form-error" role="alert">
              {error}
            </p>
          )}
          <Button
            className="login-submit"
            type="submit"
            variant="primary"
            disabled={!token || busy}
          >
            {busy ? t('正在确认…') : t('验证并进入')}
            <ChevronRight size={14} aria-hidden="true" />
          </Button>
        </form>
        <footer className="login-footnote">
          <span>
            <i aria-hidden="true" />
            {t('本地值守会话')} · {t('关闭页面后自动休眠')}
          </span>
          <a href="/">{t('返回生命体主页')} ↗</a>
        </footer>
      </section>
    </main>
  )
}
