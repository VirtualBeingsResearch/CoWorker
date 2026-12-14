import { useCallback, useEffect, useRef, useState } from 'react';
import { ExternalLink, RefreshCw, Sparkles, TriangleAlert } from 'lucide-react';
import { Button, DisclosureRow, Input, SegmentedControl, Switch } from '@coworker/ui/primitives';
import { SettingsRow } from '@coworker/ui/patterns';

import { t } from '../../../i18n/admin';
import { SETTINGS_ITEMS, settingsItemHref } from '../../adminNavigation';
import { useHubNavigate } from '../../pageChrome';
import { SettingsCard, SettingsFacts } from '../SettingsSurface';
import type { SettingsPanelProps } from '../types';

type PlatformStatus = {
  running: boolean;
  configured_enabled: boolean;
  pending_restart: boolean;
  web_ui_available: boolean;
  portal_url: string | null;
  origin: string | null;
  host_domain: string | null;
  storage: 'sqlite' | 'postgres';
  state_carried_to_postgres: boolean;
  bootstrapped: boolean;
  account_count: number;
  human_account_count: number;
  space_count: number;
};

export function PlatformSettingsPanel({
  value,
  change,
  saving,
  request,
  secretInputs,
  setSecretInputs,
  secretStatus,
}: SettingsPanelProps) {
  const navigate = useHubNavigate();
  const [status, setStatus] = useState<PlatformStatus | null>(null);
  const [statusError, setStatusError] = useState('');
  const [actionError, setActionError] = useState('');
  const [handoffBusy, setHandoffBusy] = useState(false);
  const wasSavingRef = useRef(false);

  const loadStatus = useCallback(async () => {
    try {
      const next = await request<PlatformStatus>('/api/admin/platform/status');
      setStatus(next);
      setStatusError('');
    } catch (error) {
      setStatusError(error instanceof Error ? error.message : t('协作平台状态读取失败'));
    }
  }, [request]);

  useEffect(() => {
    let active = true;
    void request<PlatformStatus>('/api/admin/platform/status')
      .then(next => {
        if (active) {
          setStatus(next);
          setStatusError('');
        }
      })
      .catch(error => {
        if (active) {
          setStatusError(error instanceof Error ? error.message : t('协作平台状态读取失败'));
        }
      });
    return () => {
      active = false;
    };
  }, [request]);

  useEffect(() => {
    if (wasSavingRef.current && !saving) {
      void loadStatus();
    }
    wasSavingRef.current = saving;
  }, [loadStatus, saving]);

  const openBootstrapHandoff = async () => {
    setHandoffBusy(true);
    setActionError('');
    try {
      const res = await request<{ url: string }>('/api/admin/platform/bootstrap-handoff', {
        method: 'POST',
      });
      window.open(res.url, '_blank', 'noopener,noreferrer');
    } catch (error) {
      setActionError(error instanceof Error ? error.message : t('无法生成初始化接力链接'));
    } finally {
      setHandoffBusy(false);
    }
  };

  const openMaintenanceRestart = () => {
    const maintenanceItem = SETTINGS_ITEMS.find(item => item.id === 'maintenance');
    const href = maintenanceItem
      ? settingsItemHref(maintenanceItem)
      : `${window.location.pathname}?section=runtime&runtime_tab=maintenance`;
    navigate(href);
  };

  const enabled = value.enabled === true;
  const storage = value.storage === 'postgres' ? 'postgres' : 'sqlite';
  const carriedToPg = status?.state_carried_to_postgres === true;
  const dbUrlSecret = secretStatus['platform.database_url'];
  const bootstrapSecret = secretStatus['platform.bootstrap_token'];

  const statusBadge = status?.running
    ? { label: t('运行中'), tone: 'success' as const }
    : status?.pending_restart
      ? { label: t('待重启生效'), tone: 'warning' as const }
      : { label: t('未启用'), tone: 'neutral' as const };

  const needsBootstrap = Boolean(status?.running && !status.bootstrapped);
  const calloutTitle = needsBootstrap
    ? t('平台已就绪，尚未创建首位管理员')
    : status?.running
      ? t('协作平台正在运行')
      : status?.pending_restart
        ? t('配置已保存，等待安全重启')
        : t('内置协作平台尚未启用');
  const calloutHint = needsBootstrap
    ? t('点击右侧按钮直接建号并设置本地密码，无需手动复制引导令牌。')
    : status?.running
      ? t('可直接打开协作空间，或在空间设置中生成邀请链接拉入成员。')
      : status?.pending_restart
        ? t('前往系统维护执行安全重启后，内置协作平台将按新配置启动。')
        : t('在下方开启“启用内置协作平台”并保存覆盖，然后安全重启即可使用。');

  return (
    <>
      <SettingsCard
        title={t('协作平台运行状态')}
        description={t('内置协作平台与搭档控制台共用同一端口，开启并保存后需安全重启 Coworker 生效。')}
        badge={statusBadge}
      >
        {statusError && (
          <div className="platform-card-notice">
            <div className="notice amber">
              <TriangleAlert size={15} />
              {statusError}
            </div>
          </div>
        )}
        {actionError && (
          <div className="platform-card-notice">
            <div className="notice amber">
              <TriangleAlert size={15} />
              {actionError}
            </div>
          </div>
        )}
        {status && (
          <div className="platform-facts-wrap">
            <SettingsFacts
              facts={[
                {
                  label: t('运行状态'),
                  value: status.running
                    ? status.bootstrapped
                      ? t('运行中 · 已初始化')
                      : t('运行中 · 待创建首个管理员')
                    : t('未启动'),
                },
                {
                  label: t('平台账号'),
                  value: String(status.account_count),
                },
                {
                  label: t('协作空间'),
                  value: String(status.space_count),
                },
                {
                  label: t('存储后端'),
                  value: status.storage === 'postgres' ? 'PostgreSQL' : 'SQLite',
                },
              ]}
            />
          </div>
        )}
        <div className="platform-callout-wrap">
          <div className={`platform-callout${needsBootstrap ? ' is-highlight' : ''}`}>
            <div className="platform-callout-copy">
              <strong>{calloutTitle}</strong>
              <span>{calloutHint}</span>
            </div>
            <div className="platform-callout-actions">
              {needsBootstrap && (
                <Button
                  type="button"
                  variant="primary"
                  size="sm"
                  disabled={handoffBusy}
                  onClick={() => void openBootstrapHandoff()}
                >
                  <Sparkles size={14} />
                  {t(handoffBusy ? '正在打开初始化…' : '初始化首个管理员')}
                </Button>
              )}
              {status?.running && status.web_ui_available && status.portal_url && (
                <Button
                  type="button"
                  variant={status.bootstrapped ? 'primary' : 'outline'}
                  size="sm"
                  onClick={() => window.open(status.portal_url!, '_blank', 'noopener,noreferrer')}
                >
                  <ExternalLink size={14} />
                  {t('打开协作空间')}
                </Button>
              )}
              {status?.pending_restart && (
                <Button type="button" variant="outline" size="sm" onClick={openMaintenanceRestart}>
                  <RefreshCw size={14} />
                  {t('前往安全重启')}
                </Button>
              )}
              <Button type="button" variant="outline" size="sm" onClick={() => void loadStatus()}>
                <RefreshCw size={14} />
                {t('刷新状态')}
              </Button>
            </div>
          </div>
        </div>
      </SettingsCard>

      <SettingsCard
        title={t('基础与访问入口')}
        description={t('控制内置协作平台开关、对外访问域名及成员地址后缀。')}
        badge={{ label: t('修改后需安全重启'), tone: 'neutral' }}
      >
        <div className="settings-rows platform-settings-rows">
          <SettingsRow
            label={t('启用内置协作平台')}
            hint={t('关闭时不加载平台模块与路由；开启后通过 /platform-ui/ 进入协作空间。')}
          >
            <Switch
              checked={enabled}
              disabled={carriedToPg}
              onChange={event => change('enabled', event.target.checked)}
            >
              {t(enabled ? '已启用' : '未启用')}
            </Switch>
          </SettingsRow>
          <SettingsRow
            label={t('对外访问地址（Public URL）')}
            hint={t('留空默认使用本机监听地址。公网部署请填写固定域名或 Named Tunnel，切勿填写 Quick Tunnel 临时域名。')}
          >
            <Input
              value={String(value.public_url || '')}
              onChange={event => change('public_url', event.target.value)}
              placeholder="https://team.example.com"
            />
          </SettingsRow>
          <SettingsRow
            label={t('账号归属域名（Host Domain）')}
            hint={t('留空默认取对外访问地址主机名，决定成员地址 @handle@domain。')}
          >
            <Input
              value={String(value.host_domain || '')}
              onChange={event => change('host_domain', event.target.value)}
              placeholder="team.example.com"
            />
          </SettingsRow>
        </div>
        <DisclosureRow
          className="platform-advanced-disclosure"
          summary={
            <div className="platform-advanced-summary">
              <span>{t('高级选项：静态首次引导令牌（仅无头/脚本化初始化时使用，普通用户无需配置）')}</span>
              <span className="hub-pill" data-tone="neutral">
                {bootstrapSecret?.configured
                  ? t('已配置 · 尾号 {{last4}}', { last4: bootstrapSecret.last4 || '' })
                  : t('已自动托管')}
              </span>
            </div>
          }
        >
          <div className="settings-rows platform-settings-rows">
            <SettingsRow
              label={t('首次引导令牌（可选）')}
              hint={
                bootstrapSecret?.configured
                  ? t('当前已配置 · 尾号 {{last4}}（留空保留；通常由系统自动管理）', {
                      last4: bootstrapSecret.last4 || '',
                    })
                  : t('留空保存启用时会自动生成，无需手动输入。')
              }
            >
              <Input
                type="password"
                value={secretInputs['platform.bootstrap_token'] || ''}
                onChange={event =>
                  setSecretInputs({ ...secretInputs, 'platform.bootstrap_token': event.target.value })
                }
                placeholder={
                  bootstrapSecret?.configured
                    ? t('已配置（留空保留）')
                    : t('自动生成，或填写至少 32 位密钥')
                }
              />
            </SettingsRow>
          </div>
        </DisclosureRow>
      </SettingsCard>

      <SettingsCard
        title={t('数据存储')}
        description={t('默认使用 SQLite 与节点共享 im/im.sqlite；切换到 PostgreSQL 时会一次性迁出节点状态，之后不可直接切回。')}
        badge={{ label: t('修改后需安全重启'), tone: 'neutral' }}
      >
        {carriedToPg && (
          <div className="platform-card-notice">
            <div className="notice amber">
              <TriangleAlert size={15} />
              {t('节点状态已迁移到 PostgreSQL，禁止关闭平台或直接切回 SQLite。')}
            </div>
          </div>
        )}
        <div className="settings-rows platform-settings-rows">
          <SettingsRow
            label={t('存储引擎')}
            hint={t('个人或轻量团队推荐 SQLite（零配置）；多人并发协作可切换至 PostgreSQL。')}
          >
            <SegmentedControl
              name="platform-storage"
              label={t('存储引擎')}
              value={storage}
              disabled={carriedToPg}
              onChange={next => change('storage', next)}
              options={[
                { value: 'sqlite', label: t('SQLite（默认）') },
                { value: 'postgres', label: 'PostgreSQL' },
              ]}
            />
          </SettingsRow>
          {storage === 'postgres' && (
            <>
              <SettingsRow
                label={t('PostgreSQL 连接串')}
                hint={
                  dbUrlSecret?.configured
                    ? t('当前已配置 · 尾号 {{last4}}', { last4: dbUrlSecret.last4 || '' })
                    : t('格式：postgres://user:pass@host:5432/dbname')
                }
              >
                <Input
                  type="password"
                  value={secretInputs['platform.database_url'] || ''}
                  onChange={event =>
                    setSecretInputs({
                      ...secretInputs,
                      'platform.database_url': event.target.value,
                    })
                  }
                  placeholder={
                    dbUrlSecret?.configured
                      ? t('已配置（留空保留）')
                      : 'postgres://user:pass@127.0.0.1:5432/coworker'
                  }
                />
              </SettingsRow>
              <SettingsRow
                label={t('PostgreSQL Schema（可选）')}
                hint={t('留空使用默认 schema。')}
              >
                <Input
                  value={String(value.database_schema || '')}
                  onChange={event => change('database_schema', event.target.value)}
                  placeholder="coworker_platform"
                />
              </SettingsRow>
            </>
          )}
        </div>
      </SettingsCard>
    </>
  );
}
