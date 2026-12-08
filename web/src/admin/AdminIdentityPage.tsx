import { Button, Input, Textarea } from '@coworker/ui/primitives';
import { useState, useEffect, useRef } from 'react';
import { TriangleAlert, Save, RefreshCw, FileText } from 'lucide-react';
import { type AdminIdentity } from './AdminLogin';
import type { Json } from './settings/types';
import { t } from '../i18n/admin';
import { SpriteIdentitySubject } from './SpriteIdentity';
import { type PromptTemplateData, PromptTemplateEditor } from './PromptTemplateEditor';
import { useAdminSubject, SubjectBar } from './SubjectBar';
import { useLoad, api, Loading, Panel, Field } from './primitives';

const SYSTEM_PROMPT_VARIABLE_DESCRIPTIONS: Record<string, string> = {
  IDENTITY: '姓名、位置与人格身份',
  ENVIRONMENT: '操作系统、Node.js 运行时、目录与时区',
  INSTINCTS: '内置本能与新生指引',
  GUIDELINES: '通用行为与记忆指引',
  LANGUAGE_POLICY: '参与者回复语言策略',
  THINKING: 'thinking.md 中的可选思维内容',
  CHANNELS: '当前信道的可选操作指引',
  SKILLS: '已加载 Skill 的可选注册表',
  PALACES: '已加载 Palace 的可选注册表',
};

/**
 * Identity and prompt of the main line or of one sprite, picked at the top:
 * both use the same editor, only where the files live differs. The subject is
 * a URL parameter, so a sprite's page can be linked to from its sprite page.
 */
export function Identity({ onIdentity, hostName }: { onIdentity: (identity: AdminIdentity) => void; hostName: string }) {
  const subject = useAdminSubject(hostName);
  const [subjectDirty, setSubjectDirty] = useState(false);
  const pick = (next: string) => {
    // Another subject is another page as far as unsaved edits are concerned.
    if (subjectDirty && !window.confirm(t('当前页面有未保存修改，确定离开？'))) return;
    setSubjectDirty(false);
    subject.setSubjectId(next);
  };
  return <div className="page-stack">
    <SubjectBar subject={subject} onChange={pick} extraLinks={subject.subjectId ? [
      { href: `?section=runtime&subject=${encodeURIComponent(subject.subjectId)}`, label: '运行中心' },
      { href: `?section=memory&subject=${encodeURIComponent(subject.subjectId)}`, label: '记忆中心' },
    ] : undefined} />
    {subject.subjectId
      ? <SpriteIdentitySubject key={subject.subjectId} id={subject.subjectId} archived={subject.archived} onDirtyChange={setSubjectDirty} />
      : <MainIdentity onIdentity={onIdentity} onDirtyChange={setSubjectDirty} />}
  </div>;
}

function MainIdentity({ onIdentity, onDirtyChange }: { onIdentity: (identity: AdminIdentity) => void; onDirtyChange: (dirty: boolean) => void }) {
  const identity = useLoad(() => api<Json>('/api/admin/identity'), []);
  const systemPrompt = useLoad(() => api<PromptTemplateData>('/api/admin/system-prompt'), []);
  const [draft, setDraft] = useState<Json | null>(null);
  const [saved, setSaved] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState('');
  const [promptDirty, setPromptDirty] = useState(false);
  useEffect(() => { if (identity.data) setDraft({ ...identity.data }); }, [identity.data]);
  const identityDirty = Boolean(identity.data && draft && ['name', 'current_location', 'personality'].some(key => (draft[key] || '') !== (identity.data?.[key] || '')));
  const dirtyCallback = useRef(onDirtyChange);
  dirtyCallback.current = onDirtyChange;
  useEffect(() => { dirtyCallback.current(identityDirty || promptDirty); }, [identityDirty, promptDirty]);
  if (identity.loading || !draft) return <Loading error={identity.error} />;
  const updateIdentityDraft = (patch: Json) => {
    setSaved(false);
    setSaveError('');
    setDraft(current => current ? { ...current, ...patch } : current);
  };
  const save = async () => {
    if (!identityDirty || saving) return;
    setSaving(true);
    setSaved(false);
    setSaveError('');
    try {
      await api<Json>('/api/admin/identity', { method: 'PUT', body: JSON.stringify(draft) });
      const session = await api<AdminIdentity>('/api/admin/session/verify', { method: 'POST' });
      onIdentity(session);
      setSaved(true);
      await Promise.all([identity.reload(), systemPrompt.reload()]);
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : t('保存失败'));
    } finally {
      setSaving(false);
    }
  };
  const promptData = systemPrompt.data;
  return <>
    <Panel title="身份信息" note="保存会直接写入身份文件，并立即刷新 System Prompt 缓存以保持一致；后续推理将使用新身份。">
      <div className="identity-form">
        <Field label="姓名" hint="留空时，她可以自己决定称呼。"><Input value={draft.name || ''} placeholder={t('尚未命名')} onChange={event => updateIdentityDraft({ name: event.target.value })} /></Field>
        <Field label="现居地"><Input value={draft.current_location || ''} onChange={event => updateIdentityDraft({ current_location: event.target.value })} /></Field>
        <Field label="人格"><Textarea value={draft.personality || ''} placeholder={t('描述她如何说话、如何做选择，以及希望保持的边界。')} onChange={event => updateIdentityDraft({ personality: event.target.value })} /></Field>
      </div>
      {saveError && <div className="notice error" role="alert"><TriangleAlert size={16} /><span>{saveError}</span></div>}
      {saved && <div className="notice success">{t('身份档案与 System Prompt 缓存已同步更新。')}</div>}
      <div className="panel-actions"><span className={'save-state ' + (identityDirty ? 'dirty' : '')}>{t(identityDirty ? '有未保存修改' : '身份档案已同步')}</span><Button variant="primary" className="primary" disabled={saving || !identityDirty} onClick={() => void save()}><Save size={15} />{t(saving ? '正在保存…' : '保存档案')}</Button></div>
    </Panel>
    <Panel title="System Prompt 模板" note="通过只读分段变量组合 Prompt；自定义正文和方括号标题会原样保留。保存后需要安全重启。">
      {systemPrompt.loading || !promptData ? <Loading error={systemPrompt.error} /> : <PromptTemplateEditor data={promptData} variant="main" descriptions={SYSTEM_PROMPT_VARIABLE_DESCRIPTIONS} onDirtyChange={setPromptDirty}
        onSave={async template => { await api('/api/admin/config', { method: 'PATCH', body: JSON.stringify({ changes: { agent: { system_prompt_template: template } } }) }); await systemPrompt.reload(); }}
        onRestoreInherited={async () => { await api('/api/admin/config', { method: 'PATCH', body: JSON.stringify({ clear_overrides: ['agent.system_prompt_template'] }) }); await systemPrompt.reload(); }} />}
    </Panel>
    <Panel title="当前 System Prompt" note="只读展示 Agent 当前实际使用的缓存版本；不包含工具 Schema、短期上下文或本轮消息。" action={<Button variant="outline" size="sm" className="ghost mini" disabled={systemPrompt.loading} onClick={() => void systemPrompt.reload()}><RefreshCw size={14} />{t('重新读取')}</Button>}>
      {systemPrompt.loading || !promptData ? <Loading error={systemPrompt.error} /> : <><div className="system-prompt-facts"><span><b>{promptData.characters ?? 0}</b>{t('字符')}</span><span><b>{promptData.lines ?? 0}</b>{t('行')}</span><em>{t('只读')}</em></div><details className="system-prompt-preview"><summary><FileText size={16} /><span>{t('展开完整 System Prompt')}</span><small>{t('内容可选择复制，但不能在这里编辑')}</small></summary><pre tabIndex={0}><code>{promptData.content || ''}</code></pre></details></>}
    </Panel>
  </>;
}
