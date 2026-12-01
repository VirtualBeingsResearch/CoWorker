/**
 * The System Prompt template workbench, shared by the main line's identity page
 * and a sprite's. The main line's template is an override in admin_config.json
 * that takes effect after a safe restart; a sprite's template lives in its
 * manifest and applies from its next turn on.
 */
import { ReactNode, useEffect, useRef, useState } from 'react';
import { Plus, RotateCcw, Save, TriangleAlert } from 'lucide-react';
import { LineNumberTextarea } from './LineNumberTextarea';
import { Loading } from './primitives';
import { t } from '../i18n/admin';

/** One section a template can include, as the server renders it right now. */
export type PromptSectionPreview = {
  name: string;
  variable: string;
  content_variable: string;
  full_text: string;
  content: string;
  available: boolean;
  lines: number;
};

/** The template half of a system-prompt response. */
export type PromptTemplateData = {
  default_template: string;
  desired_template: string;
  variables: string[];
  section_previews?: PromptSectionPreview[];
  /** Main line: the template is an override in admin_config.json, not the startup configuration. */
  overridden?: boolean;
  /** Main line: the running prompt still predates the saved template. */
  prompt_pending_restart?: boolean;
  /** Sprite: the variables a custom template must include. */
  mandatory_variables?: string[];
  /** The prompt as rendered right now, for the read-only panel beside the editor. */
  content?: string;
  characters?: number;
  lines?: number;
};

const MAX_TEMPLATE_CHARS = 100000;

export type PromptTemplateEditorProps = {
  data: PromptTemplateData;
  variant: 'main' | 'sprite';
  /** Receives the template to store; the default template is passed as an empty string. */
  onSave: (template: string) => Promise<void>;
  /** Main line only: drops the override, so the startup configuration applies again. */
  onRestoreInherited?: () => Promise<void>;
  /** One line about what happens to the running prompt after a save; shown under the status. */
  note?: ReactNode;
  descriptions: Record<string, string>;
  /** Reports whether the draft differs from the stored template. */
  onDirtyChange?: (dirty: boolean) => void;
};

export function PromptTemplateEditor({ data, variant, onSave, onRestoreInherited, note, descriptions, onDirtyChange }: PromptTemplateEditorProps) {
  const [draft, setDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<{ kind: 'success' | 'error'; text: string } | null>(null);
  const editor = useRef<HTMLTextAreaElement | null>(null);
  useEffect(() => { setDraft(String(data.desired_template || data.default_template || '')); }, [data]);
  const dirty = draft !== null && draft !== String(data.desired_template || '');
  const dirtyCallback = useRef(onDirtyChange);
  dirtyCallback.current = onDirtyChange;
  useEffect(() => { dirtyCallback.current?.(dirty); }, [dirty]);
  if (draft === null) return <Loading />;
  const isSprite = variant === 'sprite';
  const mandatory = data.mandatory_variables ?? [];
  const missingMandatory = mandatory.filter(name => !draft.includes(`{{${name}}}`));
  const save = async () => {
    if (!isSprite && !draft.trim()) {
      setMessage({ kind: 'error', text: t('完整替换模式需要填写非空 System Prompt。') });
      return;
    }
    setSaving(true);
    setMessage(null);
    try {
      // The default template is stored as no override at all.
      const stored = draft === data.default_template || (isSprite && !draft.trim()) ? '' : draft;
      await onSave(stored);
      setMessage({ kind: 'success', text: t(isSprite ? '模板已保存，精灵从下一轮起使用新模板。' : '模板已保存，将在安全重启后用于所有新推理。') });
    } catch (error) {
      setMessage({ kind: 'error', text: error instanceof Error ? error.message : t('保存失败') });
    } finally {
      setSaving(false);
    }
  };
  const restoreInherited = async () => {
    if (!onRestoreInherited) return;
    setSaving(true);
    setMessage(null);
    try {
      await onRestoreInherited();
      setMessage({ kind: 'success', text: t('管理端模板覆盖已清除，将在安全重启后恢复启动配置。') });
    } catch (error) {
      setMessage({ kind: 'error', text: error instanceof Error ? error.message : t('保存失败') });
    } finally {
      setSaving(false);
    }
  };
  const insertVariable = (name: string) => {
    const token = `{{${name}}}`;
    const current = draft;
    const start = editor.current?.selectionStart ?? current.length;
    const end = editor.current?.selectionEnd ?? start;
    const prefix = start > 0 && current[start - 1] !== '\n' ? '\n' : '';
    const suffix = end < current.length && current[end] !== '\n' ? '\n' : '';
    const inserted = `${prefix}${token}${suffix}`;
    setDraft(current.slice(0, start) + inserted + current.slice(end));
    setMessage(null);
    requestAnimationFrame(() => {
      const cursor = start + inserted.length;
      editor.current?.focus();
      editor.current?.setSelectionRange(cursor, cursor);
    });
  };
  const variables = data.variables || [];
  const sectionPreviews = data.section_previews || variables.map(name => ({
    name,
    variable: name,
    content_variable: `${name}_CONTENT`,
    full_text: '',
    content: '',
    available: false,
    lines: 0,
  }));
  const usedSections = new Set(sectionPreviews.filter(section => (
    draft.includes(`{{${section.variable}}}`) || draft.includes(`{{${section.content_variable}}}`)
  )).map(section => section.name));
  const usesBuiltInSections = usedSections.size > 0;
  const lines = draft.split('\n');
  const blankLines = lines.filter(line => !line.trim()).length;
  const custom = isSprite ? data.desired_template !== data.default_template : Boolean(data.overridden);
  const pendingRestart = Boolean(data.prompt_pending_restart);
  // A sprite's custom template starts from the variables it cannot do without.
  const replacePreset = isSprite ? `${mandatory.map(name => `{{${name}}}`).join('\n\n')}\n\n[CUSTOM]\n` : '';
  return <div className="system-prompt-template-workbench">
    <div className="system-prompt-template-status"><span><b>{t(custom ? (isSprite ? '自定义模板' : '管理端覆盖') : (isSprite ? '默认模板' : '继承启动配置'))}</b><small>{t(custom ? (isSprite ? '自定义模板保存在精灵清单里。' : '当前期望模板保存在 admin_config.json。') : (isSprite ? '当前使用默认布局：专属定位在最前，之后是身份与各项准则。' : '当前没有管理端模板覆盖。'))}</small></span><em className={pendingRestart ? 'pending' : 'active'}>{t(pendingRestart ? '等待安全重启' : '当前已生效')}</em></div>
    {pendingRestart && <div className="notice amber"><TriangleAlert size={16} /><span>{t('当前运行仍使用旧模板；安全重启后，主 Agent、Bubble 和潜意识会统一使用新模板。')}</span><a className="ghost mini" href="?section=runtime&runtime_tab=maintenance">{t('前往安全重启')}</a></div>}
    {note && !pendingRestart && <div className="notice"><span>{note}</span></div>}
    {!usesBuiltInSections && draft.trim() && mandatory.length === 0 && <div className="notice amber"><TriangleAlert size={16} /><span>{t('此模板没有引用任何内置分段，将完全替换 Identity、语言策略、Skill、Palace 和 Channel 指引。')}</span></div>}
    {draft.trim() && missingMandatory.length > 0 && <div className="notice amber"><TriangleAlert size={16} /><span>{t('此模板缺少必含变量：{{variables}}。保存会被拒绝；留空则使用默认布局。', { variables: missingMandatory.map(name => `{{${name}}}`).join('、') })}</span></div>}
    <div className="system-prompt-presets"><span>{t('快捷预设')}</span><button type="button" className="ghost mini" onClick={() => { setDraft(String(data.default_template || '')); setMessage(null); }}>{t(isSprite ? '恢复默认模板' : '恢复标准模板')}</button><button type="button" className="ghost mini" onClick={() => { setDraft(`${data.default_template}\n\n[CUSTOM]\n`); setMessage(null); }}>{t(isSprite ? '在默认模板后追加' : '在标准模板后追加')}</button><button type="button" className="ghost mini" onClick={() => { setDraft(replacePreset); setMessage(null); }}>{t('完全替换')}</button></div>
    <div className="system-prompt-template-grid">
      <div className="system-prompt-variable-list">
        <b>{t('可用分段变量')}</b>
        <small>{t('展开区段可预览当前运行内容，并选择插入完整区段或仅正文；同一区段只能选择一种。')}</small>
        {sectionPreviews.map(section => <details className="system-prompt-variable-card" key={section.name}>
          <summary><span><code>{`{{${section.variable}}}`}</code>{mandatory.includes(section.variable) && <span className="prompt-variable-mandatory">{t('必含')}</span>}<small>{t(descriptions[section.name] || '')}</small></span><em>{section.available ? t('{{count}} 行', { count: section.lines }) : t('当前为空')}</em></summary>
          <div className="system-prompt-variable-card-body">
            <div className="system-prompt-variable-actions">
              <button type="button" disabled={usedSections.has(section.name)} onClick={() => insertVariable(section.variable)}><Plus size={12} /><span>{t('完整区段')}<code>{`{{${section.variable}}}`}</code></span></button>
              <button type="button" disabled={usedSections.has(section.name)} onClick={() => insertVariable(section.content_variable)}><Plus size={12} /><span>{t('仅正文')}<code>{`{{${section.content_variable}}}`}</code></span></button>
            </div>
            {!section.available ? <p>{t('当前运行实例中此可选区段为空；渲染时会自动省略。')}</p> : <div className="system-prompt-section-previews">
              <span>{t('完整区段')}</span><pre>{section.full_text}</pre>
              <span>{t('仅正文')}</span><pre>{section.content}</pre>
            </div>}
          </div>
        </details>)}
      </div>
      <label className="system-prompt-template-editor">
        <span>{t('期望模板')}<small>{t('{{lines}} 行 · {{blank}} 个空白行 · {{count}} / 100000 字符', { lines: lines.length, blank: blankLines, count: draft.length })}</small></span>
        <LineNumberTextarea ref={editor} wrapperClassName="system-prompt-line-number-field" showSummary={false} maxLength={MAX_TEMPLATE_CHARS} spellCheck={false} value={draft} aria-label={t('System Prompt 期望模板')} onChange={event => { setDraft(event.target.value); setMessage(null); }} placeholder={t(isSprite ? '留空使用默认布局，或填写完整模板并插入左侧分段变量。' : '填写完整 System Prompt，或插入左侧分段变量。')} />
      </label>
    </div>
    <div className="system-prompt-template-help"><code>{'\\{{NAME}}'}</code><span>{t('用于输出字面量 {{NAME}}；未知、重复、未独占一行，或同一区段同时使用完整与正文变量都会被拒绝。')}</span></div>
    {message && <div className={`notice ${message.kind}`} role={message.kind === 'error' ? 'alert' : 'status'}>{message.text}</div>}
    <div className="panel-actions"><span className={'save-state ' + (dirty ? 'dirty' : '')}>{t(dirty ? '有未保存修改' : '当前模板草稿已同步')}</span><button type="button" className="primary" disabled={saving || !dirty || (!isSprite && !draft.trim())} onClick={() => void save()}><Save size={15} />{t(saving ? '正在保存…' : '保存模板')}</button>{onRestoreInherited && <button type="button" className="ghost" disabled={saving || !data.overridden} onClick={() => void restoreInherited()}><RotateCcw size={15} />{t('恢复继承')}</button>}<button type="button" className="ghost" disabled={saving || !dirty} onClick={() => { setDraft(String(data.desired_template || '')); setMessage(null); }}>{t('放弃修改')}</button></div>
  </div>;
}
