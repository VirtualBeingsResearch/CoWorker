import { useEffect } from 'react';
import { ChevronRight, TriangleAlert, Database, RotateCcw, ShieldCheck, KeyRound, FileCog, RefreshCw, Fingerprint, Brain, Plus, Trash2, Save } from 'lucide-react';
import { useNavigationGuard } from './useAdminNavigation';
import { settingsPanelLabels, settingsPanelRegistration } from './settings/registry';
import { Button, Select } from '@coworker/ui/primitives';
import type { Json } from './settings/types';
import { useSettingsDraft } from './settings/useSettingsDraft';
import { createSettingsRow, settingsRowKey } from './settings/settingsRowIdentity';
import { CONFIG_LABELS } from './settings/configLabels';
import { SearchBackendOrderEditor } from './settings/searchBackends';
import { t } from '../i18n/admin';
import { useLoad, api, Loading, Panel, Field } from './primitives';
import { ConfigurationField, ExtraCommunicationTokens, ProviderModelCapabilityEditor, ProviderModelPriceEditor, humanize } from './ConfigurationFields';
import { FALLBACK_PROVIDER_TYPES, providerOptions, providerTypeSelectEntries, thinkingEffortOptions } from './providerSettings';

const GROUP_LABELS: Record<string, string> = {
  llm: '模型与 Provider',
  i18n: '运行语言',
  memory: '记忆系统',
  agent: 'Agent 循环',
  web_search: '联网搜索',
  api: 'API 服务',
  wecom: '企业微信',
  admin: '管理端',
  ...settingsPanelLabels(),
};

const HIDDEN_CONFIG = new Set(['admin.token', 'agent.system_prompt_template', 'agent.paused', 'api.communication_tokens']);

const LLM_MODEL_ORCHESTRATION_FIELDS = new Set(['summary_provider', 'summary_model', 'summary_thinking', 'fallbacks', 'vision_provider', 'vision_model', 'vision_thinking']);

const WEB_SEARCH_FIELD_ORDER = [
  'strategy',
  'provider',
  'provider_order',
  'disabled_providers',
  'timeout_seconds',
  'ddgs_backend',
  'bocha_api_key',
  'zhipu_api_key',
  'zhipu_use_llm_key',
  'zhipu_api_base',
  'zhipu_search_engine',
  'zhipu_content_size',
  'zhipu_prime_api_key',
  'zhipu_prime_use_llm_key',
  'zhipu_prime_api_base',
  'zhipu_prime_content_size',
  'zhipu_prime_location',
  'deepseek_api_key',
  'deepseek_use_llm_key',
  'deepseek_api_base',
  'qianfan_api_key',
  'qianfan_api_base',
  'linkai_api_key',
  'linkai_api_base',
  'anysearch_api_key',
  'anysearch_anonymous',
  'anysearch_zone',
  'anysearch_language',
  'serply_api_key',
  'tavily_api_key',
  'tavily_search_depth',
  'searxng_url',
  'searxng_language',
  'searxng_categories',
  'keenable_api_key',
  'keenable_anonymous',
];

const LLM_CONFIG_FIELD_ORDER = [
  'default_provider',
  'default_model',
  'max_tokens',
  'thinking_effort',
  'summary_provider',
  'summary_model',
  'summary_thinking',
  'summary_thinking_effort',
  'fallbacks',
  'fallback_recovery_seconds',
  'vision_provider',
  'vision_model',
  'vision_thinking',
  'vision_thinking_effort',
  'managed_providers',
  'model_prices',
];

function orderedConfigEntries(group: string, value: Json): [string, unknown][] {
  const order = group === 'llm' ? LLM_CONFIG_FIELD_ORDER : group === 'web_search' ? WEB_SEARCH_FIELD_ORDER : null;
  if (!order || !value || Array.isArray(value) || typeof value !== 'object') {
    return Object.entries(value || {});
  }
  const rank = new Map(order.map((key, index) => [key, index]));
  return Object.entries(value).sort(([left], [right]) => {
    const leftRank = rank.get(left) ?? Number.MAX_SAFE_INTEGER;
    const rightRank = rank.get(right) ?? Number.MAX_SAFE_INTEGER;
    return leftRank - rightRank || left.localeCompare(right);
  });
}

export function Settings() {
  const { data, error, setData } = useLoad(() => api<Json>('/api/admin/config'), []);
  if (!data) return <Loading error={error} />;
  return <SettingsForm data={data} setData={setData} />;
}

function SettingsForm({ data, setData }: { data: Json; setData: (data: Json) => void }) {
  const settings = useSettingsDraft({
    serverData: data,
    updateServerData: setData,
    request: api,
  });
  const {
    change,
    changeProvider,
    clearOverridePaths,
    dirtyGroups,
    draft,
    group,
    invalidJsonDrafts,
    isHot,
    message,
    resetGroup,
    save,
    saving,
    secretInputs,
    selectGroup,
    setInvalidJsonText,
    setSecretInputs,
    toggleClearOverride,
  } = settings;
  useNavigationGuard('settings', dirtyGroups.size > 0 || invalidJsonDrafts.size > 0);
  const groupDirty = dirtyGroups.has(group) || invalidJsonDrafts.size > 0;
  const showPriceAnchor = group === 'llm' && window.location.hash === '#model-pricing';
  useEffect(() => {
    if (!showPriceAnchor) return;
    const frame = window.requestAnimationFrame(() => {
      document.getElementById('model-pricing')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [showPriceAnchor]);
  const effectiveProviders = data.effective_providers || [];
  const providerTypes: Json[] = Array.isArray(data.provider_types) && data.provider_types.length ? data.provider_types : FALLBACK_PROVIDER_TYPES;
  const externalProviders = effectiveProviders.filter((provider: Json) => !provider.managed);
  const providerNames = Array.from(new Set([
    ...effectiveProviders,
    ...(draft.llm?.managed_providers || []),
  ].map((provider: Json) => String(provider.name || '')).filter(Boolean)));
  const groups = Object.keys(draft).filter(k => GROUP_LABELS[k]);
  const adminToken = data.secret_status['admin.token'];
  const activeAdminToken = adminToken;
  const providerSource = data.sources?.providers ? t('、{{source}}', { source: data.sources.providers }) : '';
  const configNote = t('有效配置来自 {{env}}{{providers}}，并由 {{override}} 覆盖。', { env: '.env', providers: providerSource, override: data.override_path });
  const groupOverrides = (data.overridden_fields || []).filter((path: string) => {
    const field = path.split('.')[1] || '';
    return path.startsWith(`${group}.`)
      && !HIDDEN_CONFIG.has(path)
      && field !== 'config_file'
      && !field.endsWith('runtime_config_file')
      && !(group === 'llm' && /_(api_key|base_url)$/.test(field));
  });
  const CustomSettingsPanel = settingsPanelRegistration(group)?.component;
  return <div className="settings-layout">
    <nav className="subnav">{groups.map(k => <button className={group === k ? 'active' : ''} disabled={saving} onClick={() => selectGroup(k)} key={k}><span>{t(GROUP_LABELS[k])}{dirtyGroups.has(k) && <i className="settings-dirty-dot" title={t('有未保存修改')} />}</span><ChevronRight size={14} /></button>)}</nav>
    <Panel title={GROUP_LABELS[group]} note={configNote} className="config-panel">
      {data.pending_restart && <div className="notice amber"><TriangleAlert size={16} />{t('存在等待重启的修改')}</div>}
      {group !== 'admin' && groupOverrides.length > 0 && <div className="config-override-strip"><div><Database size={16} /><span><b>{t('管理端覆盖')}</b><small>{t('这些字段不会跟随启动环境变化；可以恢复为继承配置。')}</small></span></div><div>{groupOverrides.map((path: string) => {
        const pending = clearOverridePaths.has(path);
        return <button className={pending ? 'pending' : ''} key={path} onClick={() => toggleClearOverride(path)}><span>{t(CONFIG_LABELS[path] || humanize(path.split('.')[1] || path))}</span><RotateCcw size={12} />{t(pending ? '保存后恢复继承' : '恢复继承')}</button>;
      })}</div></div>}
      {group === 'admin' ? <div className="admin-settings-status">
        <section className={`admin-security-hero ${activeAdminToken?.configured ? 'ready' : 'missing'}`}><div className="security-seal"><ShieldCheck size={27} /><i /></div><div><span>{t('保护状态')}</span><h3>{t(activeAdminToken?.configured ? '管理端访问已受保护' : '管理端令牌尚未配置')}</h3><p>{activeAdminToken?.configured ? t('当前令牌已加载，仅显示尾号 {{last4}}。完整值不会发送到浏览器。', { last4: activeAdminToken.last4 }) : t('请在启动环境中设置 ADMIN__TOKEN，然后重启 Coworker。')}</p></div><b>{t(activeAdminToken?.configured ? '已启用' : '未启用')}</b></section>
        <div className="admin-setting-cards"><article><KeyRound size={18} /><div><span>{t('令牌来源')}</span><b>{adminToken?.configured ? 'ADMIN__TOKEN' : t('未配置')}</b><small>{t('令牌只能通过启动配置轮换，管理页不会回显或覆盖。')}</small></div></article><article><FileCog size={18} /><div><span>{t('配置覆盖文件')}</span><code>{data.override_path}</code><small>{t('其他设置在这里持久化；管理员令牌不写入普通表单。')}</small></div></article><article><RefreshCw size={18} /><div><span>{t('配置生效状态')}</span><b>{t(data.pending_restart ? '等待安全重启' : '当前配置已加载')}</b><small>{t(data.pending_restart ? '保存的修改会在下一次安全重启后生效。' : '当前没有等待重启的管理端修改。')}</small></div></article><article><Fingerprint size={18} /><div><span>{t('浏览器会话')}</span><b>{t('关闭页面后仍然有效')}</b><small>{t('管理员令牌保存在此浏览器，退出本次值守后才会移除。')}</small></div></article></div>
        <div className="admin-security-note"><TriangleAlert size={16} /><p><b>{t('如何轮换管理员令牌')}</b><span>{t('修改部署环境中的')} <code>ADMIN__TOKEN</code>{t('，再执行安全重启。旧会话会在重启后失效。')}</span></p></div>
      </div> : <>{CustomSettingsPanel ? <CustomSettingsPanel value={draft[group] || {}} change={change} apply={save} dirty={dirtyGroups.has(group)} saving={saving} request={api} secretInputs={secretInputs} setSecretInputs={setSecretInputs} secretStatus={data.secret_status || {}} /> : <>{group === 'llm' && <div className="llm-config-overview"><div className="llm-config-copy"><Brain size={22} /><div><span>{t('启动配置')}</span><h3>{t('启动默认值与服务连接')}</h3><p>{t('这里决定 Coworker 重启时先连接哪个模型服务。运行中的模型切换、摘要模型和降级链请在“模型编排”页面调整。')}</p></div></div><div className="llm-config-facts"><span><b>{t(draft.llm.default_provider || '未设置')}</b>{t('启动 Provider')}</span><span><b>{t(draft.llm.default_model || '使用 Provider 默认值')}</b>{t('启动模型')}</span><span><b>{effectiveProviders.length}</b>{t('个可用连接')}</span><span><b>{draft.llm.model_prices?.length || 0}</b>{t('个定价模型')}</span></div></div>}<div className="config-fields">{group === 'llm' && <div className="config-section-heading"><div><b>{t('启动默认值')}</b><small>{t('只在进程启动时读取；修改后需要安全重启。')}</small></div></div>}{group === 'i18n' && <div className="config-section-heading"><div><b>{t('实例级运行语言')}</b><small>{t('语言控制系统 Prompt、工具说明和系统通知；修改后需要安全重启。')}</small></div></div>}{group === 'agent' && <div className="config-section-heading"><div><b>{t('空闲唤醒策略')}</b><small>{t('主动模式适合大多数用户，会按间隔继续运行；Passive 模式主要用于开发者控制，只等待外部事件，也可在总览中手动“继续运行”。')}</small></div></div>}{group === 'wecom' && <div className="config-section-heading"><div><b>{t('长连接热配置')}</b><small>{t('保存后立即启用、停用或重连企业微信；切换期间可能短暂不可用，无需重启 Coworker。')}</small></div></div>}{group === 'web_search' && <div className="config-section-heading"><div><b>{t('搜索后端')}</b><small>{t('用下面的列表调整自动模式顺序，并关闭不需要的后端。关闭后，自动模式、固定后端和模型指定都不会再用它。未配置密钥的后端会自动跳过。DDGS 不需要密钥。智谱、智谱套餐和 DeepSeek 默认只用各自的搜索密钥；打开“使用模型密钥”后，搜索密钥留空时才使用模型配置里的对应 API Key。智谱套餐搜索需要 GLM Coding Plan 的 API Key，与开放平台 Web Search 密钥不通用。保存后立即生效。')}</small></div></div>}{group === 'web_search' && <SearchBackendOrderEditor value={draft.web_search || {}} onChange={change} />}{orderedConfigEntries(group, draft[group]).map(([key, value]) => {
        const path = `${group}.${key}`;
        if (HIDDEN_CONFIG.has(path) || key === 'config_file' || path.endsWith('runtime_config_file')) return null;
        if (group === 'web_search' && (key === 'provider_order' || key === 'disabled_providers')) return null;
        if (group === 'llm' && (key === 'providers_file' || LLM_MODEL_ORCHESTRATION_FIELDS.has(key) || /_(api_key|base_url)$/.test(key))) return null;
        if (key === 'model_prices' && Array.isArray(value)) return <ProviderModelPriceEditor key={key} value={value} providerNames={providerNames} onChange={next => change('model_prices', next)} />;
        if (key === 'managed_providers' && Array.isArray(value)) return <div className="provider-editor" key={key}>
          <div className="provider-editor-head"><div><b>{t('Provider 连接')} <em className="effect-badge hot">{t('修改后立即生效')}</em></b><small>{t('一个连接代表一套模型服务地址、接口协议、访问密钥和模型能力。正在执行的单次调用不受影响，下一次调用使用新连接。')}</small></div><button className="ghost mini" onClick={() => change('managed_providers', [...value, createSettingsRow({ name: '', type: 'openai', api_key: '', base_url: '', default_model: '', model_capabilities: [] })])}><Plus size={14} />{t('添加连接')}</button></div>
          <div className="provider-source-note"><Database size={16} /><p><b>{t('配置来源彼此独立')}</b><span><code>.env</code> {t('和')} <code>providers.json</code>{t('中的连接只读展示；下方只编辑管理端覆盖，不会复制或接管外部密钥。')}</span></p></div>
          {externalProviders.length > 0 && <div className="provider-effective"><b>{t('外部有效连接（只读）')}</b>{externalProviders.map((provider: Json) => <span key={provider.name}><strong>{provider.name}</strong><code>{provider.type}</code><small>{provider.base_url || t('协议默认地址')}</small></span>)}</div>}
          {value.length ? value.map((provider: Json, index: number) => {
            const secretPath = `llm.managed_providers.${index}.api_key`;
            const status = data.secret_status[secretPath];
            const selectedType = providerTypes.find((item: Json) => item.type === (provider.type || 'openai'));
            return <article className="provider-row" key={settingsRowKey(provider)}>
              <Field label="连接名称" hint="在模型编排中引用的名称"><input value={provider.name || ''} onChange={e => changeProvider(index, 'name', e.target.value)} placeholder={t('例如 openai-work')} /></Field>
              <Field label="接口协议" hint={selectedType?.apis?.length ? t('支持协议：{{apis}}', { apis: selectedType.apis.join(' / ') }) : undefined}><Select value={provider.type || 'openai'} onChange={type => changeProvider(index, 'type', type)} options={providerTypeSelectEntries(providerTypes, provider.type || 'openai')} /></Field>
              <Field label="服务地址（Base URL）"><input value={provider.base_url || ''} onChange={e => changeProvider(index, 'base_url', e.target.value)} placeholder={selectedType?.default_base_url || t('留空使用协议默认地址')} /></Field>
              <Field label="默认模型" hint="调用未指定模型时使用"><input value={provider.default_model || ''} onChange={e => changeProvider(index, 'default_model', e.target.value)} placeholder={selectedType?.default_model || t('可留空')} /></Field>
              <Field label="API Key" hint={status?.configured ? t('当前已配置 · 尾号 {{last4}}', { last4: status.last4 || '' }) : t('当前未配置')}><input type="password" value={secretInputs[secretPath] || ''} onChange={e => setSecretInputs({ ...secretInputs, [secretPath]: e.target.value })} placeholder={status?.configured ? t('••••••••{{last4}}（留空保留）', { last4: status.last4 || '' }) : t('输入 API Key')} /></Field>
              <ProviderModelCapabilityEditor value={Array.isArray(provider.model_capabilities) ? provider.model_capabilities : []} onChange={next => changeProvider(index, 'model_capabilities', next)} />
              <button className="danger-icon provider-remove" title={t('移除 Provider')} onClick={() => { change('managed_providers', value.filter((_: unknown, i: number) => i !== index)); setSecretInputs(current => Object.fromEntries(Object.entries(current).filter(([path]) => !path.startsWith('llm.managed_providers.')))); }}><Trash2 size={15} /></button>
            </article>;
          }) : <div className="provider-empty">{t('还没有可用的 Provider 连接。点击“添加连接”配置模型服务。')}</div>}
        </div>;
        if (group === 'llm' && key.endsWith('thinking_effort')) return <Field key={key} label={CONFIG_LABELS[path] || humanize(key)} hint="空值沿用 Provider 默认；none 关闭思考，其余档位按 Provider 原生能力映射"><Select value={String(value || '')} onChange={effort => change(key, effort)} options={thinkingEffortOptions()} /></Field>;
        if (path === 'llm.default_provider') return <Field key={key} label={CONFIG_LABELS[path]} hint="Coworker 启动后首先使用的连接"><Select value={String(value)} onChange={name => change(key, name)} options={[...(!providerNames.includes(String(value)) ? [{ value: String(value), label: String(value) }] : []), ...providerOptions(providerNames)]} /></Field>;
        return <ConfigurationField key={path} path={path} value={value} change={next => change(key, next)} secretInputs={secretInputs} setSecretInputs={setSecretInputs} secretStatus={data.secret_status || {}} invalidJsonText={invalidJsonDrafts.get(path)} setInvalidJsonText={setInvalidJsonText} hot={isHot(path)} passiveMode={Boolean(draft.agent?.passive_mode)} activeAdminToken={activeAdminToken} />;
      })}{group === 'api' && <ExtraCommunicationTokens tokens={(draft.api?.communication_tokens && typeof draft.api.communication_tokens === 'object' && !Array.isArray(draft.api.communication_tokens)) ? draft.api.communication_tokens : {}} change={next => change('communication_tokens', next)} secretInputs={secretInputs} setSecretInputs={setSecretInputs} secretStatus={data.secret_status || {}} hot={isHot('api.communication_tokens')} />}</div></>}
      {message && <div className={`notice ${message.kind}`} role={message.kind === 'error' ? 'alert' : 'status'}>{message.text}</div>}
      <div className="panel-actions" data-dirty={groupDirty || undefined}>
        <span className={`save-state${groupDirty ? ' dirty' : ''}`}>{t(groupDirty ? '有未保存修改' : '当前分组已同步')}</span>
        <Button variant="primary" disabled={saving || !dirtyGroups.has(group) || invalidJsonDrafts.size > 0} onClick={() => void save()}>
          <Save size={15} />
          {t(saving ? '正在保存…' : ['wecom', 'weixin', 'telegram', 'channel_access'].includes(group) ? '保存并立即应用' : '保存覆盖')}
        </Button>
        <Button variant="ghost" disabled={saving || !groupDirty} onClick={resetGroup}>{t('放弃本组修改')}</Button>
      </div></>}
    </Panel>
  </div>;
}
