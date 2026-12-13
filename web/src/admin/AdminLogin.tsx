import { useState, type FormEvent } from 'react';
import { ChevronRight, KeyRound } from 'lucide-react';
import { AdminLanguageSwitch, t, tr } from '../i18n/admin';
import { clearAdminToken, persistAdminToken } from '../lib/adminToken';
import { ADMIN_CREDENTIAL_USERNAME, ADMIN_PASSWORD_AUTOCOMPLETE, ADMIN_USERNAME_AUTOCOMPLETE } from '../lib/browserCredentials';
import { api } from './primitives';

export type AdminIdentity = { name: string; confirmation_name: string };

export function AdminLoading({ message }: { message: string }) {
  return <>
    <AdminLanguageSwitch className="admin-language-toggle-floating" />
    <main className="admin-login">
      <div className="state-box"><span className="state-pulse"><i /><i /><i /></span><span>{message}</span></div>
    </main>
  </>;
}

export function AdminLogin({ onReady }: { onReady: (identity: AdminIdentity) => void }) {
  const [token, setToken] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = async (event: FormEvent) => {
    event.preventDefault(); setBusy(true); setError('');
    persistAdminToken(token);
    try {
      const result = await api<AdminIdentity>('/api/admin/session/verify', { method: 'POST' });
      onReady(result);
    } catch (e) {
      clearAdminToken();
      setError(e instanceof Error ? e.message : t('验证失败'));
    } finally { setBusy(false); }
  };
  return <main className="admin-login">
    <AdminLanguageSwitch className="admin-language-toggle-floating" />
    <section className="login-card">
      <div className="login-presence">
        <div className="hub-brand-mark"><img src="/favicon.png" alt="" /></div>
        <div>
          <p className="eyebrow">{t('本地控制台')}</p>
          <h1>{tr('web.hub.title')}</h1>
          <p className="login-copy">{t('查看生命迹象，调整她的运行方式，并谨慎触碰记忆。')}</p>
        </div>
        <div className="login-life-trace" aria-hidden="true"><i /><i /><i /><i /><i /><i /><i /><i /><i /></div>
        <div className="login-assurance"><span><i />{t('本地值守')}</span><span>{t('关闭页面后仍然保留')}</span></div>
      </div>
      <div className="login-access">
        <p className="access-step">{t('访问步骤 01')}</p>
        <div><h2>{t('确认照看权限')}</h2><p>{t('使用管理员令牌开启这次值守会话。')}</p></div>
        <form onSubmit={submit}>
          <input className="credential-username" type="text" name="username" value={ADMIN_CREDENTIAL_USERNAME} autoComplete={ADMIN_USERNAME_AUTOCOMPLETE} readOnly tabIndex={-1} aria-hidden="true" />
          <label><span>{t('管理员令牌')}</span><div className="token-input"><KeyRound size={17} /><input autoFocus type="password" name="password" value={token} onChange={e => setToken(e.target.value)} placeholder={t('输入 ADMIN__TOKEN')} autoComplete={ADMIN_PASSWORD_AUTOCOMPLETE} /></div></label>
          {error && <p className="form-error" role="alert">{error}</p>}
          <button className="primary" disabled={!token || busy}>{busy ? t('正在确认…') : tr('web.hub.sign_in')}<ChevronRight size={16} /></button>
        </form>
        <a href="/">{t('返回生命体主页')} <ChevronRight size={14} /></a>
      </div>
    </section>
  </main>;
}
