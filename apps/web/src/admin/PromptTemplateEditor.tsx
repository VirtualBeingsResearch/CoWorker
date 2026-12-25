/**
 * The System Prompt template workbench, shared by the main line's identity page
 * and a sprite's. The main line's template is an override in admin_config.json
 * that takes effect after a safe restart; a sprite's template lives in its
 * manifest and applies from its next turn on.
 */
import { Button, SegmentedTabPanel, SegmentedTabs } from '@coworker/ui/primitives'
import { type ReactNode, useId, useMemo, useRef, useState } from 'react'
import { Check, Copy, Eye, PencilLine, Plus, RotateCcw, Save, TriangleAlert } from 'lucide-react'
import { LineNumberTextarea } from './LineNumberTextarea'
import { renderPromptPreview, type PromptTemplateIssue } from './promptPreview'
import { t } from '../i18n/admin'

/** One section a template can include, as the server renders it right now. */
export type PromptSectionPreview = {
  name: string
  variable: string
  content_variable: string
  full_text: string
  content: string
  available: boolean
  lines: number
}

/** The template half of a system-prompt response. */
export type PromptTemplateData = {
  default_template: string
  desired_template: string
  variables: string[]
  section_previews?: PromptSectionPreview[]
  /** Main line: the template is an override in admin_config.json, not the startup configuration. */
  overridden?: boolean
  /** Main line: the running prompt still predates the saved template. */
  prompt_pending_restart?: boolean
  /** Sprite: the variables a custom template must include. */
  mandatory_variables?: string[]
  /** The prompt as rendered right now, for the read-only panel beside the editor. */
  content?: string
  characters?: number
  lines?: number
}

const MAX_TEMPLATE_CHARS = 100000

function formatIssue(issue: PromptTemplateIssue): string {
  switch (issue.code) {
    case 'too_long':
      return t('模板超过 100000 字符上限。')
    case 'unknown_variable':
      return t('包含未知变量 {{variable}}，保存会被拒绝。', { variable: `{{${issue.variable}}}` })
    case 'standalone_variable':
      return t('变量 {{variable}} 必须独占一行，前后不能有其他文字。', {
        variable: `{{${issue.variable}}}`,
      })
    case 'duplicate_variable':
      return t('变量 {{variable}} 重复出现，每个变量最多使用一次。', {
        variable: `{{${issue.variable}}}`,
      })
    case 'conflicting_variable':
      return t('区段 {{variable}} 同时引用了完整区段与仅正文变量，只能保留其一。', {
        variable: issue.variable,
      })
    case 'missing_mandatory':
      return t('此模板缺少必含变量：{{variables}}。保存会被拒绝；留空则使用默认布局。', {
        variables: issue.variables.map((name) => `{{${name}}}`).join('、'),
      })
  }
}

export type PromptTemplateEditorProps = {
  data: PromptTemplateData
  variant: 'main' | 'sprite'
  /** Receives the template to store; the default template is passed as an empty string. */
  onSave: (template: string) => Promise<void>
  /** Main line only: drops the override, so the startup configuration applies again. */
  onRestoreInherited?: () => Promise<void>
  /** One line about what happens to the running prompt after a save; shown under the status. */
  note?: ReactNode
  descriptions: Record<string, string>
  /** The editable value and dirty state belong to the subject switch guard. */
  draft: string
  dirty: boolean
  onDraftChange: (draft: string) => void
}

export function storedPromptTemplate(data: PromptTemplateData) {
  return data.desired_template || data.default_template || ''
}

export function promptTemplateDirty(data: PromptTemplateData, draft: string, isSprite: boolean) {
  const effectiveDraft = isSprite && !draft.trim() ? data.default_template : draft
  return effectiveDraft !== storedPromptTemplate(data)
}

export function PromptTemplateEditor({
  data,
  variant,
  onSave,
  onRestoreInherited,
  note,
  descriptions,
  draft,
  dirty,
  onDraftChange,
}: PromptTemplateEditorProps) {
  const [mode, setMode] = useState<'edit' | 'preview'>('edit')
  const tabsId = useId()
  const [copied, setCopied] = useState(false)
  const [saving, setSaving] = useState(false)
  const [message, setMessage] = useState<{ kind: 'success' | 'error'; text: string } | null>(null)
  const editor = useRef<HTMLTextAreaElement | null>(null)
  const isSprite = variant === 'sprite'
  const mandatory = useMemo(() => data.mandatory_variables ?? [], [data.mandatory_variables])
  const variables = useMemo(() => data.variables || [], [data.variables])
  const sectionPreviews = useMemo(
    () =>
      data.section_previews ||
      variables.map((name) => ({
        name,
        variable: name,
        content_variable: `${name}_CONTENT`,
        full_text: '',
        content: '',
        available: false,
        lines: 0,
      })),
    [data.section_previews, variables],
  )
  const preview = useMemo(
    () =>
      renderPromptPreview(draft ?? '', sectionPreviews, {
        defaultTemplate: String(data.default_template || ''),
        allowedVariables: variables,
        fallbackToDefault: isSprite,
        mandatoryVariables: mandatory,
      }),
    [draft, sectionPreviews, data.default_template, variables, isSprite, mandatory],
  )

  const changeDraft = (next: string) => {
    onDraftChange(next)
    setMessage(null)
  }

  const save = async () => {
    if (!isSprite && !draft.trim()) {
      setMessage({ kind: 'error', text: t('完整替换模式需要填写非空 System Prompt。') })
      return
    }
    setSaving(true)
    setMessage(null)
    try {
      // The default template is stored as no override at all.
      const stored = draft === data.default_template || (isSprite && !draft.trim()) ? '' : draft
      await onSave(stored)
      setMessage({
        kind: 'success',
        text: t(
          isSprite
            ? '模板已保存，精灵从下一轮起使用新模板。'
            : '模板已保存，将在安全重启后用于所有新推理。',
        ),
      })
    } catch (error) {
      setMessage({ kind: 'error', text: error instanceof Error ? error.message : t('保存失败') })
    } finally {
      setSaving(false)
    }
  }
  const restoreInherited = async () => {
    if (!onRestoreInherited) return
    setSaving(true)
    setMessage(null)
    try {
      await onRestoreInherited()
      setMessage({ kind: 'success', text: t('管理端模板覆盖已清除，将在安全重启后恢复启动配置。') })
    } catch (error) {
      setMessage({ kind: 'error', text: error instanceof Error ? error.message : t('保存失败') })
    } finally {
      setSaving(false)
    }
  }
  const insertVariable = (name: string) => {
    const token = `{{${name}}}`
    const current = draft
    const start = editor.current?.selectionStart ?? current.length
    const end = editor.current?.selectionEnd ?? start
    const prefix = start > 0 && current[start - 1] !== '\n' ? '\n' : ''
    const suffix = end < current.length && current[end] !== '\n' ? '\n' : ''
    const inserted = `${prefix}${token}${suffix}`
    changeDraft(current.slice(0, start) + inserted + current.slice(end))
    setMode('edit')
    requestAnimationFrame(() => {
      const cursor = start + inserted.length
      editor.current?.focus()
      editor.current?.setSelectionRange(cursor, cursor)
    })
  }
  const copyPreview = async () => {
    if (!preview.text) return
    try {
      await navigator.clipboard.writeText(preview.text)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1800)
    } catch {
      // Clipboard API may be unavailable on non-secure origins.
    }
  }
  const usedSections = new Set(
    sectionPreviews
      .filter(
        (section) =>
          draft.includes(`{{${section.variable}}}`) ||
          draft.includes(`{{${section.content_variable}}}`),
      )
      .map((section) => section.name),
  )
  const usesBuiltInSections = usedSections.size > 0
  const lines = draft.split('\n')
  const blankLines = lines.filter((line) => !line.trim()).length
  const custom = isSprite
    ? data.desired_template !== data.default_template
    : Boolean(data.overridden)
  const pendingRestart = Boolean(data.prompt_pending_restart)
  // A sprite's custom template starts from the variables it cannot do without.
  const replacePreset = isSprite
    ? `${mandatory.map((name) => `{{${name}}}`).join('\n\n')}\n\n[CUSTOM]\n`
    : ''
  const hasBlockingIssues = preview.issues.length > 0
  return (
    <div className="system-prompt-template-workbench">
      <div className="system-prompt-template-status">
        <span>
          <b>
            {t(
              custom
                ? isSprite
                  ? '自定义模板'
                  : '管理端覆盖'
                : isSprite
                  ? '默认模板'
                  : '继承启动配置',
            )}
          </b>
          <small>
            {t(
              custom
                ? isSprite
                  ? '自定义模板保存在精灵清单里。'
                  : '当前期望模板保存在 admin_config.json。'
                : isSprite
                  ? '当前使用默认布局：专属定位在最前，之后是身份与各项准则。'
                  : '当前没有管理端模板覆盖。',
            )}
          </small>
        </span>
        <em className={pendingRestart ? 'pending' : 'active'}>
          {t(pendingRestart ? '等待安全重启' : '当前已生效')}
        </em>
      </div>
      {pendingRestart && (
        <div className="notice amber">
          <TriangleAlert size={16} />
          <span>
            {t('当前运行仍使用旧模板；安全重启后，主 Agent、Bubble 和潜意识会统一使用新模板。')}
          </span>
          <a className="ghost mini" href="?section=runtime&runtime_tab=maintenance">
            {t('前往安全重启')}
          </a>
        </div>
      )}
      {note && !pendingRestart && (
        <div className="notice">
          <span>{note}</span>
        </div>
      )}
      {!usesBuiltInSections && draft.trim() && mandatory.length === 0 && (
        <div className="notice amber">
          <TriangleAlert size={16} />
          <span>
            {t(
              '此模板没有引用任何内置分段，将完全替换 Identity、语言策略、Skill、Palace 和 Channel 指引。',
            )}
          </span>
        </div>
      )}
      {preview.issues.map((issue, idx) => (
        <div className="notice amber" key={`${issue.code}-${idx}`}>
          <TriangleAlert size={16} />
          <span>{formatIssue(issue)}</span>
        </div>
      ))}
      <div className="system-prompt-presets">
        <span>{t('快捷预设')}</span>
        <Button
          variant="outline"
          size="sm"
          type="button"
          className="ghost mini"
          onClick={() => changeDraft(data.default_template || '')}
        >
          {t(isSprite ? '恢复默认模板' : '恢复标准模板')}
        </Button>
        <Button
          variant="outline"
          size="sm"
          type="button"
          className="ghost mini"
          onClick={() => changeDraft(`${data.default_template}\n\n[CUSTOM]\n`)}
        >
          {t(isSprite ? '在默认模板后追加' : '在标准模板后追加')}
        </Button>
        <Button
          variant="outline"
          size="sm"
          type="button"
          className="ghost mini"
          onClick={() => changeDraft(replacePreset)}
        >
          {t('完全替换')}
        </Button>
      </div>
      <div className="system-prompt-template-grid">
        <div className="system-prompt-variable-list">
          <b>{t('可用分段变量')}</b>
          <small>
            {t('展开区段可预览当前运行内容，并选择插入完整区段或仅正文；同一区段只能选择一种。')}
          </small>
          {sectionPreviews.map((section) => (
            <details className="system-prompt-variable-card" key={section.name}>
              <summary>
                <span>
                  <code>{`{{${section.variable}}}`}</code>
                  {mandatory.includes(section.variable) && (
                    <span className="prompt-variable-mandatory">{t('必含')}</span>
                  )}
                  <small>{t(descriptions[section.name] || '')}</small>
                </span>
                <em>
                  {section.available ? t('{{count}} 行', { count: section.lines }) : t('当前为空')}
                </em>
              </summary>
              <div className="system-prompt-variable-card-body">
                <div className="system-prompt-variable-actions">
                  <button
                    type="button"
                    disabled={usedSections.has(section.name)}
                    onClick={() => insertVariable(section.variable)}
                  >
                    <Plus size={12} />
                    <span>
                      {t('完整区段')}
                      <code>{`{{${section.variable}}}`}</code>
                    </span>
                  </button>
                  <button
                    type="button"
                    disabled={usedSections.has(section.name)}
                    onClick={() => insertVariable(section.content_variable)}
                  >
                    <Plus size={12} />
                    <span>
                      {t('仅正文')}
                      <code>{`{{${section.content_variable}}}`}</code>
                    </span>
                  </button>
                </div>
                {!section.available ? (
                  <p>{t('当前运行实例中此可选区段为空；渲染时会自动省略。')}</p>
                ) : (
                  <div className="system-prompt-section-previews">
                    <span>{t('完整区段')}</span>
                    <pre>{section.full_text}</pre>
                    <span>{t('仅正文')}</span>
                    <pre>{section.content}</pre>
                  </div>
                )}
              </div>
            </details>
          ))}
        </div>
        <div className="system-prompt-template-editor">
          <div className="system-prompt-editor-head">
            <SegmentedTabs
              tabsId={tabsId}
              className="prompt-mode-switch"
              label={t('模板编辑与预览')}
              value={mode}
              onChange={setMode}
              options={[
                {
                  value: 'edit',
                  label: (
                    <>
                      <PencilLine size={13} aria-hidden="true" />
                      {t('编辑模板')}
                    </>
                  ),
                },
                {
                  value: 'preview',
                  label: (
                    <>
                      <Eye size={13} aria-hidden="true" />
                      {t('预览最终 Prompt')}
                    </>
                  ),
                },
              ]}
            />
            {mode === 'edit' ? (
              <small>
                {t('{{lines}} 行 · {{blank}} 个空白行 · {{count}} / 100000 字符', {
                  lines: lines.length,
                  blank: blankLines,
                  count: draft.length,
                })}
              </small>
            ) : (
              <div className="prompt-preview-meta">
                <small>
                  {t('{{lines}} 行 · {{count}} 字符', {
                    lines: preview.lines,
                    count: preview.characters,
                  })}
                  {dirty ? ` · ${t('草稿预览')}` : ''}
                </small>
                <Button
                  variant="outline"
                  size="sm"
                  type="button"
                  className="ghost mini"
                  disabled={!preview.text}
                  onClick={() => void copyPreview()}
                >
                  {copied ? <Check size={12} /> : <Copy size={12} />}
                  {t(copied ? '已复制' : '复制预览')}
                </Button>
              </div>
            )}
          </div>
          <SegmentedTabPanel tabsId={tabsId} value="edit" active={mode === 'edit'}>
            <LineNumberTextarea
              ref={editor}
              wrapperClassName="system-prompt-line-number-field"
              showSummary={false}
              maxLength={MAX_TEMPLATE_CHARS}
              spellCheck={false}
              value={draft}
              aria-label={t('System Prompt 期望模板')}
              onChange={(event) => changeDraft(event.target.value)}
              placeholder={t(
                isSprite
                  ? '留空使用默认布局，或填写完整模板并插入左侧分段变量。'
                  : '填写完整 System Prompt，或插入左侧分段变量。',
              )}
            />
          </SegmentedTabPanel>
          <SegmentedTabPanel
            tabsId={tabsId}
            value="preview"
            active={mode === 'preview'}
            className="prompt-live-preview"
            focusable={!preview.text}
          >
            {preview.text ? (
              <pre tabIndex={0}>
                <code>{preview.text}</code>
              </pre>
            ) : (
              <div className="prompt-live-preview-empty">{t('当前模板渲染结果为空。')}</div>
            )}
          </SegmentedTabPanel>
        </div>
      </div>
      <div className="system-prompt-template-help">
        <code>{'\\{{NAME}}'}</code>
        <span>
          {t(
            '用于输出字面量 {{NAME}}；未知、重复、未独占一行，或同一区段同时使用完整与正文变量都会被拒绝。',
          )}
        </span>
      </div>
      {message && (
        <div
          className={`notice ${message.kind}`}
          role={message.kind === 'error' ? 'alert' : 'status'}
        >
          {message.text}
        </div>
      )}
      <div className="panel-actions">
        <span className={'save-state ' + (dirty ? 'dirty' : '')}>
          {t(dirty ? '模板有未保存修改' : isSprite ? '模板已同步' : '期望模板已同步')}
        </span>
        {onRestoreInherited && (
          <Button
            variant="outline"
            type="button"
            className="ghost"
            disabled={saving || !data.overridden}
            onClick={() => void restoreInherited()}
          >
            <RotateCcw size={15} />
            {t('清除覆盖')}
          </Button>
        )}
        <Button
          variant="primary"
          type="button"
          className="primary"
          disabled={saving || !dirty || (!isSprite && !draft.trim()) || hasBlockingIssues}
          onClick={() => void save()}
        >
          <Save size={15} />
          {t(saving ? '正在保存…' : '保存模板')}
        </Button>
      </div>
    </div>
  )
}
