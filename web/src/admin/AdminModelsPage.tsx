import { useState, useMemo } from 'react';
import { Bot, TriangleAlert, Check, Save } from 'lucide-react';
import { useNavigationGuard } from './useAdminNavigation';
import { StickyActionBar } from '@coworker/ui/patterns';
import { Button, EditableCombobox, Select, Switch } from '@coworker/ui/primitives';
import type { Json } from './settings/types';
import { t } from '../i18n/admin';
import { LineNumberTextarea } from './LineNumberTextarea';
import { useAdminSubject, SubjectBar } from './SubjectBar';
import { useLoad, api, Loading, Panel, Field } from './primitives';
import { ComboboxField } from './ConfigurationFields';
import { providerOptions, thinkingEffortOptions } from './providerSettings';

function MainModelSettings() {
  const { data, error, loading, reload, setData } = useLoad(() => api<Json>('/api/admin/model'), []);
  const catalog = useLoad(() => api<Json>('/api/admin/model/catalog'), []);
  const [switchDraft, setSwitchDraft] = useState<{ provider: string; model_id: string } | null>(null);
  const [switchError, setSwitchError] = useState('');
  const [actionMessage, setActionMessage] = useState('');
  const [switching, setSwitching] = useState(false);
  const [saving, setSaving] = useState(false);
  const [refreshingCatalog, setRefreshingCatalog] = useState(false);
  const [draftEdits, setDraftEdits] = useState<Json | null>(null);
  const [fallbackEdits, setFallbackEdits] = useState<string | null>(null);
  const draft = draftEdits ?? data;
  const fallbackText = fallbackEdits ?? (data?.fallbacks || []).join('\n');
  const switchTo = switchDraft ?? { provider: data?.active.provider || '', model_id: data?.active.model || '' };
  const resetDrafts = () => {
    setDraftEdits(null);
    setFallbackEdits(null);
    setSwitchDraft(null);
  };
  const selectedCatalog = (catalog.data?.providers || []).find((item: Json) => item.name === switchTo.provider);
  const switchModels: string[] = selectedCatalog?.models || [];
  const refreshCatalog = async () => {
    setSwitchError('');
    setActionMessage('');
    setRefreshingCatalog(true);
    try {
      const next = await api<Json>('/api/admin/model/catalog/refresh', { method: 'POST', body: JSON.stringify({}) });
      catalog.setData(next);
      const failedProviders = (next.providers || []).filter((provider: Json) => provider.error).map((provider: Json) => provider.name);
      if (failedProviders.length) {
        setSwitchError(t('模型目录刷新完成，但 {{count}} 个 Provider 拉取失败：{{providers}}', { count: failedProviders.length, providers: failedProviders.join(', ') }));
      } else {
        setActionMessage(t('模型目录已刷新。'));
      }
    } catch (catalogError) {
      setSwitchError(catalogError instanceof Error ? catalogError.message : t('模型目录刷新失败'));
    } finally {
      setRefreshingCatalog(false);
    }
  };
  const modelsDirty = Boolean(data && draft && JSON.stringify({ thinking_effort: draft.thinking_effort, summary: draft.summary, vision: draft.vision, fallbacks: draft.fallbacks, mem0: draft.mem0 }) !== JSON.stringify({ thinking_effort: data.thinking_effort, summary: data.summary, vision: data.vision, fallbacks: data.fallbacks, mem0: data.mem0 }));
  useNavigationGuard('models', modelsDirty);
  const save = async () => {
    if (!draft) return;
    setSwitchError('');
    setActionMessage('');
    setSaving(true);
    try {
      const next = await api<Json>('/api/admin/model', { method: 'PATCH', body: JSON.stringify({ thinking_effort: draft.thinking_effort, summary: draft.summary, fallbacks: draft.fallbacks, vision: draft.vision, mem0: draft.mem0 }) });
      setData(next);
      resetDrafts();
      setActionMessage(t('模型编排已保存并热更新。'));
    } catch (saveError) {
      setSwitchError(saveError instanceof Error ? saveError.message : t('模型编排更新失败'));
    } finally {
      setSaving(false);
    }
  };
  const switchModel = async () => {
    setSwitchError('');
    setActionMessage('');
    setSwitching(true);
    try {
      const next = await api<Json>('/api/admin/model/switch', { method: 'POST', body: JSON.stringify(switchTo) });
      setData(next);
      resetDrafts();
      setActionMessage(t(next.active_changed ? '主线模型已切换至 {{provider}}/{{model}}。' : '主线模型未变化，当前仍为 {{provider}}/{{model}}。', { provider: next.active.provider, model: next.active.model }));
    } catch (error) {
      setSwitchError(error instanceof Error ? error.message : t('切换模型失败'));
    } finally {
      setSwitching(false);
    }
  };
  if (loading || !draft) return <Loading error={error} />;
  const set = (path: string, value: any) => {
    setActionMessage('');
    setDraftEdits(old => {
      const next = structuredClone(old ?? draft);
      const [section, field] = path.split('.');
      if (field === undefined) next[section] = value;
      else next[section][field] = value;
      return next;
    });
  };
  const modelOptionsFor = (provider: string) => {
    const providerCatalog = (catalog.data?.providers || []).find((item: Json) => item.name === provider);
    return (providerCatalog?.models || []).map((modelId: string) => ({ value: modelId }));
  };
  const summaryModelOptions = modelOptionsFor(draft.summary.provider || draft.active.provider);
  const visionModelOptions = modelOptionsFor(draft.vision.provider);
  const mem0ModelOptions = modelOptionsFor(draft.mem0.provider || draft.active.provider);
  return <>
    <Panel title="主线模型" note="切换立即生效，并会中断正在执行的主线调用（可用来解卡）。">
      <div className="active-model"><Bot size={28} /><div><span>{t('当前生效模型')}</span><strong>{draft.active.provider}/{draft.active.model}</strong></div></div>
      <div className="inline-form"><Select aria-label={t('选择 Provider')} value={switchTo.provider} onChange={provider => { setActionMessage(''); setSwitchError(''); setSwitchDraft({ ...switchTo, provider }); }} options={[{ value: '', label: t('选择 Provider') }, ...providerOptions(draft.providers)]} /><EditableCombobox id="switch-model-input" value={switchTo.model_id} options={switchModels.map((modelId: string) => ({ value: modelId }))} onChange={next => { setActionMessage(''); setSwitchError(''); setSwitchDraft({ ...switchTo, model_id: next }); }} placeholder={t('模型 ID（留空使用默认）')} emptyMessage={t('当前 Provider 暂无模型目录，可直接输入模型 ID')} toggleLabel={t('展开模型目录')} /><div className="inline-form-actions"><Button variant="primary" disabled={!switchTo.provider || switching} onClick={() => void switchModel()}>{switching ? t('正在切换…') : t('切换模型')}</Button><Button variant="ghost" size="sm" disabled={refreshingCatalog} onClick={() => void refreshCatalog()}>{t(refreshingCatalog ? '正在刷新目录…' : '刷新模型目录')}</Button></div></div>
      <Field label="主线思考强度" hint="空值沿用 Provider 默认；none 关闭思考，其余档位按 Provider 原生能力映射" hot><Select value={draft.thinking_effort || ''} onChange={effort => set('thinking_effort', effort)} options={thinkingEffortOptions()} /></Field>
      {(switchError || selectedCatalog?.error || catalog.error) && <div className="notice error" role="alert"><TriangleAlert size={16} /><span>{switchError || selectedCatalog?.error || catalog.error}</span></div>}
      {actionMessage && <div className="notice success" role="status"><Check size={16} /><span>{actionMessage}</span></div>}
    </Panel>
    <div className="two-col">
      <Panel title="摘要与压缩" note="控制上下文压缩时使用的模型。">
        <div className="field-grid"><Field label="Provider" hint="留空时跟随主线模型"><Select value={draft.summary.provider} onChange={provider => set('summary.provider', provider)} options={[{ value: '', label: t('跟随主线（{{provider}}）', { provider: draft.active.provider }) }, ...providerOptions(draft.providers)]} /></Field><ComboboxField id="summary-model-input" label="模型" hint="留空时跟随主线模型"><EditableCombobox id="summary-model-input" value={draft.summary.model} options={summaryModelOptions} onChange={next => set('summary.model', next)} placeholder={draft.active.model} emptyMessage={t('当前 Provider 暂无模型目录，可直接输入模型 ID')} toggleLabel={t('展开模型目录')} /></ComboboxField><Switch className="switch" checked={draft.summary.thinking} onChange={e => set('summary.thinking', e.target.checked)}>{t('启用 Thinking')}</Switch><Field label="思考强度"><Select value={draft.summary.thinking_effort || ''} onChange={effort => set('summary.thinking_effort', effort)} options={thinkingEffortOptions()} /></Field></div>
      </Panel>
      <Panel title="视觉理解" note="为纯文本主模型提供图片分析能力。">
        <div className="field-grid"><Field label="Provider" hint="留空时关闭视觉分析"><Select value={draft.vision.provider} onChange={provider => set('vision.provider', provider)} options={[{ value: '', label: t('关闭') }, ...providerOptions(draft.providers)]} /></Field><ComboboxField id="vision-model-input" label="模型" hint="视觉分析使用该模型"><EditableCombobox id="vision-model-input" value={draft.vision.model} options={visionModelOptions} onChange={next => set('vision.model', next)} placeholder={t('选择推荐模型或输入模型 ID')} emptyMessage={t('当前 Provider 暂无模型目录，可直接输入模型 ID')} toggleLabel={t('展开模型目录')} /></ComboboxField><Switch className="switch" checked={draft.vision.thinking} onChange={e => set('vision.thinking', e.target.checked)}>{t('启用 Thinking')}</Switch><Field label="思考强度"><Select value={draft.vision.thinking_effort || ''} onChange={effort => set('vision.thinking_effort', effort)} options={thinkingEffortOptions()} /></Field></div>
      </Panel>
    </div>
    <Panel title="记忆 LLM（mem0 抽取）" note="控制记忆提取/去重推断使用的模型；留空跟随主线，修改后立即生效。">
      <div className="field-grid"><Field label="Provider" hint="留空时跟随主线模型"><Select value={draft.mem0.provider} onChange={provider => set('mem0.provider', provider)} options={[{ value: '', label: t('跟随主线（{{provider}}）', { provider: draft.active.provider }) }, ...providerOptions(draft.providers)]} /></Field><ComboboxField id="mem0-model-input" label="模型" hint="留空时跟随主线模型"><EditableCombobox id="mem0-model-input" value={draft.mem0.model} options={mem0ModelOptions} onChange={next => set('mem0.model', next)} placeholder={draft.active.model} emptyMessage={t('当前 Provider 暂无模型目录，可直接输入模型 ID')} toggleLabel={t('展开模型目录')} /></ComboboxField><Switch className="switch" checked={draft.mem0.thinking} onChange={e => set('mem0.thinking', e.target.checked)}>{t('启用 Thinking')}</Switch></div>
    </Panel>
    <Panel title="失败降级链" note="每行填写 provider 或 provider/model，按从上到下的顺序依次接管。">
      <LineNumberTextarea className="code-area short" aria-label={t('失败降级链')} value={fallbackText} onChange={e => { const text = e.target.value; setFallbackEdits(text); set('fallbacks', text.split('\n').map(x => x.trim()).filter(Boolean)); }} />
      <StickyActionBar
        save={{ disabled: saving || !modelsDirty, onClick: () => void save(), children: <><Save size={15} />{t(saving ? '正在保存…' : '保存并热更新')}</> }}
        cancel={{ disabled: saving || !modelsDirty, onClick: () => { setActionMessage(''); resetDrafts(); void reload(); }, children: t('放弃修改') }}
      />
    </Panel>
  </>;
}

export function Models({ hostName }: { hostName: string }) {
  const subject = useAdminSubject(hostName);
  return <div className="page-stack">
    <SubjectBar subject={subject} extraLinks={subject.subjectId ? [
      { href: `?section=runtime&subject=${encodeURIComponent(subject.subjectId)}`, label: '运行中心' },
      { href: `?section=memory&subject=${encodeURIComponent(subject.subjectId)}`, label: '记忆中心' },
      { href: `?section=identity&subject=${encodeURIComponent(subject.subjectId)}`, label: '身份档案' },
    ] : undefined} />
    {!subject.unavailable && (subject.subjectId
      ? <SpriteModelSettings key={subject.subjectId} spriteId={subject.subjectId} spriteName={subject.subjectName} />
      : <MainModelSettings />)}
  </div>;
}

type SpriteModelView = {
  subject?: string;
  sprite?: { id?: string; name?: string; status?: string };
  active?: { provider?: string; model?: string };
  configured?: { provider?: string; model?: string; thinking_effort?: string | null };
  inherits_model?: boolean;
  inherits_thinking_effort?: boolean;
  thinking_effort?: string | null;
  host_active?: { provider?: string; model?: string };
  host_thinking_effort?: string | null;
  providers?: string[];
};

function SpriteModelSettings({ spriteId, spriteName }: { spriteId: string; spriteName: string }) {
  const model = useLoad(() => api<SpriteModelView>(`/api/admin/model?sprite=${encodeURIComponent(spriteId)}`), [spriteId]);
  const catalog = useLoad(() => api<Json>('/api/admin/model/catalog'), [spriteId]);
  const [providerDraft, setProvider] = useState<string | null>(null);
  const [modelIdDraft, setModelId] = useState<string | null>(null);
  const [effortDraft, setEffort] = useState<string | null>(null);
  const [switching, setSwitching] = useState(false);
  const [saving, setSaving] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');

  const view = model.data;
  const provider = providerDraft ?? view?.configured?.provider ?? '';
  const modelId = modelIdDraft ?? view?.configured?.model ?? '';
  const effort = effortDraft ?? view?.configured?.thinking_effort ?? '';
  const resetDrafts = () => {
    setProvider(null);
    setModelId(null);
    setEffort(null);
  };

  const hostProvider = view?.host_active?.provider || '';
  const hostModel = view?.host_active?.model || '';
  const providers = useMemo(() => {
    const names: string[] = [...(view?.providers || [])];
    for (const item of catalog.data?.providers || []) {
      names.push(String((item as Json).name || (item as Json).provider || ''));
    }
    return [...new Set(names.filter(Boolean))];
  }, [view?.providers, catalog.data]);
  const providerNames = useMemo(
    () => new Set((catalog.data?.providers || []).map((item: Json) => String(item.name || item.provider || '')).filter(Boolean)),
    [catalog.data],
  );
  const modelsFor = (name: string): string[] => {
    const catalogProvider = (catalog.data?.providers || []).find((item: Json) => String(item.name || item.provider || '') === name);
    const rawModels: unknown = catalogProvider ? catalogProvider.models : null;
    const models: string[] = Array.isArray(rawModels) ? rawModels.map(model => String(model)) : [];
    return [...new Set(models.filter(Boolean))];
  };
  const effectiveProvider = provider || hostProvider;
  const effectiveModels = providerNames.has(effectiveProvider) || providers.includes(effectiveProvider)
    ? modelsFor(effectiveProvider)
    : [];
  const activeProvider = view?.active?.provider || hostProvider;
  const activeModel = view?.active?.model || hostModel;
  const inheritedModel = Boolean(view?.inherits_model);
  const currentSpriteName = view?.sprite?.name || spriteName;
  const spriteStatus = view?.sprite?.status || '';

  const refreshCatalog = async () => {
    setError('');
    setMessage('');
    setRefreshing(true);
    try {
      const next = await api<Json>('/api/admin/model/catalog/refresh', { method: 'POST', body: JSON.stringify({}) });
      catalog.setData(next);
      const failed = (next.providers || []).filter((item: Json) => item.error).map((item: Json) => item.name);
      if (failed.length) {
        setError(t('模型目录刷新完成，但 {{count}} 个 Provider 拉取失败：{{providers}}', { count: failed.length, providers: failed.join(', ') }));
      } else {
        setMessage(t('模型目录已刷新。'));
      }
    } catch (refreshError) {
      setError(refreshError instanceof Error ? refreshError.message : t('模型目录刷新失败'));
    } finally {
      setRefreshing(false);
    }
  };

  const switchSpriteModel = async () => {
    setError('');
    setMessage('');
    setSwitching(true);
    try {
      const next = await api<SpriteModelView & { active_changed?: boolean }>(
        `/api/admin/model/switch?sprite=${encodeURIComponent(spriteId)}`,
        { method: 'POST', body: JSON.stringify({ provider, model_id: modelId }) },
      );
      model.setData(next);
      resetDrafts();
      setMessage(provider
        ? t('已把精灵 {{name}} 切换到 {{provider}}/{{model}}。', { name: currentSpriteName, provider: next.active?.provider || provider, model: next.active?.model || modelId })
        : t('已让精灵 {{name}} 跟随主线模型（{{provider}}/{{model}}）。', { name: currentSpriteName, provider: next.active?.provider || activeProvider, model: next.active?.model || activeModel }));
    } catch (switchError) {
      setError(switchError instanceof Error ? switchError.message : t('切换精灵模型失败'));
    } finally {
      setSwitching(false);
    }
  };

  const saveThinkingEffort = async () => {
    setError('');
    setMessage('');
    setSaving(true);
    try {
      const next = await api<SpriteModelView>(
        `/api/admin/model?sprite=${encodeURIComponent(spriteId)}`,
        { method: 'PATCH', body: JSON.stringify({ thinking_effort: effort || null }) },
      );
      model.setData(next);
      resetDrafts();
      setMessage(effort
        ? t('已保存精灵 {{name}} 的思考强度。', { name: currentSpriteName })
        : t('已让精灵 {{name}} 跟随主线的思考强度。', { name: currentSpriteName }));
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : t('保存精灵思考强度失败'));
    } finally {
      setSaving(false);
    }
  };

  if (model.loading || !view) return <Loading error={model.error} />;

  const hostEffort = view.host_thinking_effort || '';
  return <>
    <Panel
      title="精灵模型"
      note="只覆盖这只精灵的主模型与思考强度；摘录、视觉、记忆 LLM 与失败降级链仍在主线模型设置中统一配置。"
    >
      <div className="active-model">
        <Bot size={28} />
        <div>
          <span>{t('当前生效模型')}</span>
          <strong>{activeProvider}/{activeModel}</strong>
          <small>{inheritedModel
            ? t('继承自主线')
            : t('精灵显式覆盖（{{provider}}/{{model}}）', { provider: view.configured?.provider || '—', model: view.configured?.model || '—' })}</small>
        </div>
      </div>
      {spriteStatus === 'archived' && <div className="notice amber"><TriangleAlert size={15} /><span>{t('这只精灵已归档；模型设置会保存，唤醒后生效。')}</span></div>}
      <div className="inline-form">
        <Select
          aria-label={t('选择 Provider')}
          value={provider}
          onChange={next => { setMessage(''); setError(''); setProvider(next); setModelId(''); }}
          options={[
            { value: '', label: t('跟随主线（{{provider}}）', { provider: hostProvider }) },
            ...providers.map(name => ({ value: name, label: name })),
          ]}
        />
        <EditableCombobox
          id="sprite-switch-model-input"
          value={modelId}
          options={effectiveModels.map(name => ({ value: name }))}
          onChange={next => { setMessage(''); setError(''); setModelId(next); }}
          placeholder={provider ? t('模型 ID（留空使用默认）') : t('留空跟随主线模型')}
          emptyMessage={t('当前 Provider 暂无模型目录，可直接输入模型 ID')}
          toggleLabel={t('展开模型目录')}
        />
        <div className="inline-form-actions">
          <Button variant="primary" disabled={switching} onClick={() => void switchSpriteModel()}>{switching ? t('正在切换…') : t('切换模型')}</Button>
          <Button variant="ghost" size="sm" disabled={refreshing} onClick={() => void refreshCatalog()}>{t(refreshing ? '正在刷新目录…' : '刷新模型目录')}</Button>
        </div>
      </div>
      <Field label="精灵思考强度" hint="留空跟随主线；none 关闭思考，其余档位按 Provider 原生能力映射" hot>
        <div className="inline-form">
          <Select
            aria-label={t('选择思考强度')}
            value={effort}
            onChange={next => { setMessage(''); setError(''); setEffort(next); }}
            options={[
              { value: '', label: hostEffort ? t('跟随主线（{{effort}}）', { effort: hostEffort }) : t('跟随主线') },
              ...thinkingEffortOptions().filter(option => option.value),
            ]}
          />
          <div className="inline-form-actions">
            <Button variant="primary" disabled={saving} onClick={() => void saveThinkingEffort()}>{saving ? t('正在保存…') : t('保存思考强度')}</Button>
          </div>
        </div>
      </Field>
      {(error || catalog.error) && <div className="notice error" role="alert"><TriangleAlert size={16} /><span>{error || catalog.error}</span></div>}
      {message && <div className="notice success" role="status"><Check size={16} /><span>{message}</span></div>}
    </Panel>
    <Panel title="继承自主线" note="精灵只覆盖自己的主模型；其他模型编排统一跟随主线，避免同一实例内出现两套摘要或记忆模型。">
      <div className="sprite-model-inherited-note">
        <p>{t('摘要与压缩、视觉理解、记忆 LLM（mem0 抽取）和失败降级链都继承主线设置。要调整这些，请回到主线模型设置。')}</p>
        <a className="ghost mini" href="?section=models">{t('回到主线模型设置')}</a>
      </div>
    </Panel>
  </>;
}
