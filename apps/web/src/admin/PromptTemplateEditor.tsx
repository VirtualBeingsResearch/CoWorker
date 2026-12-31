import { ac } from './adminStyles'
/**
 * The System Prompt template workbench, shared by the main line's identity page
 * and a sprite's. The main line's template is an override in admin_config.json
 * that takes effect after a safe restart; a sprite's template lives in its
 * manifest and applies from its next turn on.
 */
import { Button, SegmentedTabPanel, SegmentedTabs, DisclosureRow } from '@coworker/ui/primitives'
import { NoticeBanner, CopyButton } from '@coworker/ui/patterns'
import { noticeTone } from './noticeTone'
import { type ReactNode, useId, useMemo, useRef, useState } from 'react'
import { Eye, PencilLine, Plus, RotateCcw, Save, TriangleAlert } from 'lucide-react'
import { LineNumberTextarea } from './LineNumberTextarea'
import { renderPromptPreview, type PromptTemplateIssue } from './promptPreview'
import { type TranslateFn, useAdminI18n } from '../i18n/admin'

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

function formatIssue(issue: PromptTemplateIssue, t: TranslateFn): string {
  switch (issue.code) {
    case 'too_long':
      return t('identity.the_template_exceeds_the_100000_character_limit')
    case 'unknown_variable':
      return t('identity.contains_the_unknown_variable_variable_saving', {
        variable: `{{${issue.variable}}}`,
      })
    case 'standalone_variable':
      return t('identity.the_variable_variable_must_stand_alone_on_its', {
        variable: `{{${issue.variable}}}`,
      })
    case 'duplicate_variable':
      return t('identity.the_variable_variable_appears_more_than_once', {
        variable: `{{${issue.variable}}}`,
      })
    case 'conflicting_variable':
      return t('identity.section_variable_uses_both_the_whole_section', {
        variable: issue.variable,
      })
    case 'missing_mandatory':
      return t('identity.this_template_lacks_the_required_variables', {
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
  const { t } = useAdminI18n()
  const [mode, setMode] = useState<'edit' | 'preview'>('edit')
  const tabsId = useId()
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
      setMessage({ kind: 'error', text: t('identity.complete_replacement_requires_a_non_empty') })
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
            ? 'identity.template_saved_the_sprite_uses_it_from_its_next'
            : 'identity.template_saved_it_will_be_used_for_all_new',
        ),
      })
    } catch (error) {
      setMessage({
        kind: 'error',
        text: error instanceof Error ? error.message : t('common.save_failed'),
      })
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
      setMessage({
        kind: 'success',
        text: t('identity.the_administrator_template_override_has_been'),
      })
    } catch (error) {
      setMessage({
        kind: 'error',
        text: error instanceof Error ? error.message : t('common.save_failed'),
      })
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
    <div className={ac('system-prompt-template-workbench')}>
      <div className={ac('system-prompt-template-status')}>
        <span>
          <b>
            {t(
              custom
                ? isSprite
                  ? 'identity.custom_template'
                  : 'identity.admin_overrides'
                : isSprite
                  ? 'identity.default_template'
                  : 'identity.inherited_startup_configuration',
            )}
          </b>
          <small>
            {t(
              custom
                ? isSprite
                  ? 'identity.the_custom_template_is_stored_in_the_sprites'
                  : 'identity.the_desired_template_is_stored_in_admin_config'
                : isSprite
                  ? 'identity.the_default_layout_is_in_use_the_overlay_first'
                  : 'identity.there_is_no_administrator_template_override',
            )}
          </small>
        </span>
        <em className={ac(pendingRestart ? 'pending' : 'active')}>
          {t(pendingRestart ? 'common.waiting_for_safe_restart' : 'identity.currently_active')}
        </em>
      </div>
      {pendingRestart && (
        <NoticeBanner tone="warning" role="status">
          <TriangleAlert size={16} />
          <span>{t('identity.the_running_process_still_uses_the_old_template')}</span>
          <a className={ac('ghost mini')} href="/admin/runtime?runtime_tab=maintenance">
            {t('identity.go_to_safe_restart')}
          </a>
        </NoticeBanner>
      )}
      {note && !pendingRestart && (
        <NoticeBanner tone="info" role="status">
          <span>{note}</span>
        </NoticeBanner>
      )}
      {!usesBuiltInSections && draft.trim() && mandatory.length === 0 && (
        <NoticeBanner tone="warning" role="status">
          <TriangleAlert size={16} />
          <span>{t('identity.this_template_references_no_built_in_sections')}</span>
        </NoticeBanner>
      )}
      {preview.issues.map((issue) => (
        <NoticeBanner tone="warning" role="status">
          <TriangleAlert size={16} />
          <span>{formatIssue(issue, t)}</span>
        </NoticeBanner>
      ))}
      <div className={ac('system-prompt-presets')}>
        <span>{t('identity.quick_presets')}</span>
        <Button
          variant="outline"
          size="sm"
          type="button"
          className={ac('ghost mini')}
          onClick={() => changeDraft(data.default_template || '')}
        >
          {t(isSprite ? 'identity.restore_default_template' : 'identity.restore_standard_template')}
        </Button>
        <Button
          variant="outline"
          size="sm"
          type="button"
          className={ac('ghost mini')}
          onClick={() => changeDraft(`${data.default_template}\n\n[CUSTOM]\n`)}
        >
          {t(
            isSprite
              ? 'identity.append_to_the_default_template'
              : 'identity.append_to_standard_template',
          )}
        </Button>
        <Button
          variant="outline"
          size="sm"
          type="button"
          className={ac('ghost mini')}
          onClick={() => changeDraft(replacePreset)}
        >
          {t('identity.replace_completely')}
        </Button>
      </div>
      <div className={ac('system-prompt-template-grid')}>
        <div className={ac('system-prompt-variable-list')}>
          <b>{t('identity.available_section_variables')}</b>
          <small>{t('identity.expand_a_section_to_preview_its_current_runtime')}</small>
          {sectionPreviews.map((section) => (
            <DisclosureRow
              className={ac('system-prompt-variable-card')}
              key={section.name}
              summary={
                <>
                  <span>
                    <code>{`{{${section.variable}}}`}</code>
                    {mandatory.includes(section.variable) && (
                      <span className={ac('prompt-variable-mandatory')}>
                        {t('identity.required')}
                      </span>
                    )}
                    <small>{t(descriptions[section.name] || '')}</small>
                  </span>
                  <em>
                    {section.available
                      ? t('common.count_lines', { count: section.lines })
                      : t('identity.currently_empty')}
                  </em>
                </>
              }
            >
              <div className={ac('system-prompt-variable-card-body')}>
                <div className={ac('system-prompt-variable-actions')}>
                  <button
                    type="button"
                    disabled={usedSections.has(section.name)}
                    onClick={() => insertVariable(section.variable)}
                  >
                    <Plus size={12} />
                    <span>
                      {t('identity.full_section')}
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
                      {t('identity.body_only')}
                      <code>{`{{${section.content_variable}}}`}</code>
                    </span>
                  </button>
                </div>
                {!section.available ? (
                  <p>{t('identity.this_optional_section_is_empty_in_the_running')}</p>
                ) : (
                  <div className={ac('system-prompt-section-previews')}>
                    <span>{t('identity.full_section')}</span>
                    <pre>{section.full_text}</pre>
                    <span>{t('identity.body_only')}</span>
                    <pre>{section.content}</pre>
                  </div>
                )}
              </div>
            </DisclosureRow>
          ))}
        </div>
        <div className={ac('system-prompt-template-editor')}>
          <div className={ac('system-prompt-editor-head')}>
            <SegmentedTabs
              tabsId={tabsId}
              className={ac('prompt-mode-switch')}
              label={t('identity.template_editing_and_preview')}
              value={mode}
              onChange={setMode}
              options={[
                {
                  value: 'edit',
                  label: (
                    <>
                      <PencilLine size={13} aria-hidden="true" />
                      {t('identity.edit_template')}
                    </>
                  ),
                },
                {
                  value: 'preview',
                  label: (
                    <>
                      <Eye size={13} aria-hidden="true" />
                      {t('identity.preview_final_prompt')}
                    </>
                  ),
                },
              ]}
            />
            {mode === 'edit' ? (
              <small>
                {t('identity.lines_lines_blank_blank_lines_count_100000', {
                  lines: lines.length,
                  blank: blankLines,
                  count: draft.length,
                })}
              </small>
            ) : (
              <div className={ac('prompt-preview-meta')}>
                <small>
                  {t('identity.lines_lines_count_characters', {
                    lines: preview.lines,
                    count: preview.characters,
                  })}
                  {dirty ? ` · ${t('identity.draft_preview')}` : ''}
                </small>
                <CopyButton
                  variant="outline"
                  size="sm"
                  className={ac('ghost mini')}
                  disabled={!preview.text}
                  value={preview.text}
                  label={t('identity.copy_preview')}
                  copiedLabel={t('common.copied')}
                />
              </div>
            )}
          </div>
          <SegmentedTabPanel tabsId={tabsId} value="edit" active={mode === 'edit'}>
            <LineNumberTextarea
              ref={editor}
              wrapperClassName={ac('system-prompt-line-number-field')}
              showSummary={false}
              maxLength={MAX_TEMPLATE_CHARS}
              spellCheck={false}
              value={draft}
              aria-label={t('identity.desired_system_prompt_template')}
              onChange={(event) => changeDraft(event.target.value)}
              placeholder={t(
                isSprite
                  ? 'identity.leave_empty_for_the_default_layout_or_write_a'
                  : 'identity.enter_the_full_system_prompt_or_insert_section',
              )}
            />
          </SegmentedTabPanel>
          <SegmentedTabPanel
            tabsId={tabsId}
            value="preview"
            active={mode === 'preview'}
            className={ac('prompt-live-preview')}
            focusable={!preview.text}
          >
            {preview.text ? (
              <pre tabIndex={0}>
                <code>{preview.text}</code>
              </pre>
            ) : (
              <div className={ac('prompt-live-preview-empty')}>
                {t('identity.this_template_renders_to_nothing')}
              </div>
            )}
          </SegmentedTabPanel>
        </div>
      </div>
      <div className={ac('system-prompt-template-help')}>
        <code>{'\\{{NAME}}'}</code>
        <span>{t('identity.outputs_a_literal_name_unknown_duplicate_non')}</span>
      </div>
      {message && (
        <NoticeBanner
          tone={noticeTone(message.kind)}
          role={message.kind === 'error' ? 'alert' : 'status'}
        >
          {message.text}
        </NoticeBanner>
      )}
      <div className={ac('panel-actions')}>
        <span className={ac('save-state ' + (dirty ? 'dirty' : ''))}>
          {t(
            dirty
              ? 'identity.template_has_unsaved_changes'
              : isSprite
                ? 'identity.template_is_up_to_date'
                : 'identity.desired_template_is_up_to_date',
          )}
        </span>
        {onRestoreInherited && (
          <Button
            variant="outline"
            type="button"
            className={ac('ghost')}
            disabled={saving || !data.overridden}
            onClick={() => void restoreInherited()}
          >
            <RotateCcw size={15} />
            {t('identity.clear_override')}
          </Button>
        )}
        <Button
          variant="primary"
          type="button"
          className={ac('primary')}
          disabled={saving || !dirty || (!isSprite && !draft.trim()) || hasBlockingIssues}
          onClick={() => void save()}
        >
          <Save size={15} />
          {t(saving ? 'common.saving' : 'identity.save_template')}
        </Button>
      </div>
    </div>
  )
}
