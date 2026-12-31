import { ac } from './adminStyles'
import { Button, Input, Textarea, DisclosureRow } from '@coworker/ui/primitives'
import { NoticeBanner, useConfirm } from '@coworker/ui/patterns'
import { useState, useEffect, useMemo, useRef } from 'react'
import { TriangleAlert, Save, RefreshCw } from 'lucide-react'
import { type AdminIdentity } from './AdminLogin'
import { useAdminI18n } from '../i18n/admin'
import {
  SpriteIdentitySubject,
  type IdentityFields,
  type IdentityProfileProps,
} from './SpriteIdentity'
import {
  type PromptTemplateData,
  PromptTemplateEditor,
  promptTemplateDirty,
  storedPromptTemplate,
} from './PromptTemplateEditor'
import { spriteApiPath, SPRITE_PROMPT_VARIABLE_DESCRIPTIONS } from './sprites'
import { spriteErrorText } from './spriteWording'
import {
  useAdminSubject,
  SubjectPill,
  SubjectContextBar,
  type AdminSubjectState,
} from './SubjectBar'
import { usePageChrome } from './pageChrome'
import { api, Empty, Field, Loading, Panel, useLoad } from './primitives'

const SYSTEM_PROMPT_VARIABLE_DESCRIPTIONS: Record<string, string> = {
  IDENTITY: 'identity.name_location_and_personality_identity',
  ENVIRONMENT: 'identity.operating_system_node_js_runtime_directory_and',
  INSTINCTS: 'identity.built_in_instincts_and_newborn_guidance',
  GUIDELINES: 'common.general_behavior_and_memory_guidance',
  LANGUAGE_POLICY: 'common.participant_reply_language_policy',
  THINKING: 'common.optional_thinking_content_from_thinking_md',
  CHANNELS: 'common.optional_guidance_for_active_channels',
  SKILLS: 'common.optional_registry_of_loaded_skills',
  PALACES: 'common.optional_registry_of_loaded_palaces',
}

const MAIN_FIELDS = ['name', 'current_location', 'personality'] as const
const SPRITE_FIELDS = ['name', 'role', 'system_prompt_overlay'] as const

type SubjectScope = { id: string }
type SubjectDraft = {
  scope: SubjectScope
  profile: Partial<IdentityFields>
  template: string | null
  saved: boolean
  saving: boolean
  saveError: string
}

function emptyDraft(scope: SubjectScope): SubjectDraft {
  return { scope, profile: {}, template: null, saved: false, saving: false, saveError: '' }
}

/** Owns the subject drafts so the subject guard and save controls use the same dirty state. */
export function Identity({
  onIdentity,
  hostName,
}: {
  onIdentity: (identity: AdminIdentity) => void
  hostName: string
}) {
  const { language, t } = useAdminI18n()
  const subject = useAdminSubject(hostName)
  const { subjectId } = subject
  const scope = useMemo(() => ({ id: subjectId }), [subjectId])
  const activeScope = useRef<SubjectScope | null>(scope)
  useEffect(() => {
    activeScope.current = scope
    return () => {
      activeScope.current = null
    }
  }, [scope])
  const identityPath = subjectId ? spriteApiPath(subjectId, 'identity') : '/api/admin/identity'
  const promptPath = subjectId
    ? spriteApiPath(subjectId, 'system-prompt')
    : '/api/admin/system-prompt'
  const identity = useLoad(
    async () => ({ scope, value: await api<IdentityFields>(identityPath) }),
    [scope],
  )
  const systemPrompt = useLoad(
    async () => ({ scope, value: await api<PromptTemplateData>(promptPath) }),
    [scope],
  )
  const storedIdentity = identity.data?.scope === scope ? identity.data.value : null
  const promptData = systemPrompt.data?.scope === scope ? systemPrompt.data.value : null
  const [storedDraft, setDraft] = useState(() => emptyDraft(scope))
  const edits = storedDraft.scope === scope ? storedDraft : emptyDraft(scope)
  const updateDraft = (update: (current: SubjectDraft) => SubjectDraft) => {
    if (activeScope.current !== scope) return
    setDraft((current) => update(current.scope === scope ? current : emptyDraft(scope)))
  }

  const fields = subjectId ? SPRITE_FIELDS : MAIN_FIELDS
  const draft = storedIdentity ? { ...storedIdentity, ...edits.profile } : null
  const identityDirty = Boolean(
    draft &&
    storedIdentity &&
    fields.some((field) => (draft[field] || '') !== (storedIdentity[field] || '')),
  )
  const template = edits.template ?? (promptData ? storedPromptTemplate(promptData) : '')
  const templateDirty = Boolean(
    promptData && promptTemplateDirty(promptData, template, Boolean(subjectId)),
  )
  const request = useConfirm()
  const pickRef = useRef<(next: string) => void>(() => {})
  const pick = (next: string) => {
    if (next === subjectId) return
    const proceed = () => {
      setDraft(emptyDraft(scope))
      subject.setSubjectId(next)
    }
    if (!identityDirty && !templateDirty) {
      proceed()
      return
    }
    void (async () => {
      const ok = await request({
        title: t('common.this_page_has_unsaved_changes_leave_anyway'),
        tone: 'primary',
        confirmLabel: t('common.leave'),
      })
      if (ok) proceed()
    })()
  }
  pickRef.current = pick
  // The sprite guardrail keeps the unsaved-changes check of the old subject picker.
  const guardedSubject = useMemo<AdminSubjectState>(
    () => ({
      ...subject,
      setSubjectId: (next: string) => pickRef.current(next),
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- SubjectPill/SubjectContextBar read only these subject fields; sprites/options are not rendered here and setSubjectId is routed through pickRef
    [
      subject.subjectId,
      subject.subjectName,
      subject.unavailable,
      subject.archived,
      subject.selectedSprite,
    ],
  )
  const guard = useMemo(
    () => (subject.subjectId ? <SubjectPill subject={guardedSubject} /> : undefined),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      subject.subjectId,
      subject.subjectName,
      subject.selectedSprite?.manifest.status,
      guardedSubject,
      language,
    ],
  )
  const banner = useMemo(
    () => (subject.subjectId ? <SubjectContextBar subject={guardedSubject} /> : undefined),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [subject.subjectId, subject.subjectName, guardedSubject, language],
  )
  usePageChrome({ subject: guard, banner }, [guard, banner])

  const save = async () => {
    if (!draft || !identityDirty || edits.saving) return
    updateDraft((current) => ({ ...current, saving: true, saved: false, saveError: '' }))
    const submitted = edits.profile
    try {
      const values = Object.fromEntries(fields.map((field) => [field, draft[field] || '']))
      const data = await api<IdentityFields>(identityPath, {
        method: 'PUT',
        body: JSON.stringify(values),
      })
      if (activeScope.current !== scope) return
      identity.setData({ scope, value: data })
      updateDraft((current) => {
        const profile = { ...current.profile }
        for (const field of fields) {
          if (profile[field] === submitted[field]) delete profile[field]
        }
        return { ...current, profile }
      })
      if (!subjectId) {
        const session = await api<AdminIdentity>('/api/admin/session/verify', { method: 'POST' })
        if (activeScope.current !== scope) return
        onIdentity(session)
      }
      await Promise.all([identity.reload(), systemPrompt.reload()])
      updateDraft((current) => ({ ...current, saved: true }))
    } catch (error) {
      const saveError = subjectId
        ? spriteErrorText(error, t('common.save_failed'), t)
        : error instanceof Error
          ? error.message
          : t('common.save_failed')
      updateDraft((current) => ({ ...current, saveError }))
    } finally {
      updateDraft((current) => ({ ...current, saving: false }))
    }
  }
  const finishTemplateSave = async () => {
    if (activeScope.current !== scope) return
    await systemPrompt.reload()
    updateDraft((current) =>
      current.template === edits.template ? { ...current, template: null } : current,
    )
  }
  const saveTemplate = async (value: string) => {
    if (subjectId) {
      await api(promptPath, { method: 'PUT', body: JSON.stringify({ template: value }) })
    } else {
      await api('/api/admin/config', {
        method: 'PATCH',
        body: JSON.stringify({ changes: { agent: { system_prompt_template: value } } }),
      })
    }
    await finishTemplateSave()
  }
  const restoreInherited = async () => {
    await api('/api/admin/config', {
      method: 'PATCH',
      body: JSON.stringify({ clear_overrides: ['agent.system_prompt_template'] }),
    })
    await finishTemplateSave()
  }
  const profileProps: IdentityProfileProps = {
    draft,
    identityDirty,
    saved: edits.saved,
    saving: edits.saving,
    loadError: identity.loading ? '' : identity.error,
    saveError: edits.saveError,
    change: (field, value) =>
      updateDraft((current) => ({
        ...current,
        profile: { ...current.profile, [field]: value },
        saved: false,
        saveError: '',
      })),
    save: () => void save(),
  }

  return (
    <div className={ac('identity-page')}>
      {subject.unavailable && (
        <NoticeBanner tone="danger" role="alert" className={ac('identity-unavailable')}>
          {t('web.hub.sprite_unavailable')}
        </NoticeBanner>
      )}
      <div className={ac('identity-column')}>
        {subjectId ? (
          <SpriteIdentitySubject archived={subject.archived} {...profileProps} />
        ) : (
          <MainIdentity {...profileProps} />
        )}
        {(subjectId || draft) && (
          <Panel
            className={ac('identity-prompt-cache')}
            title="identity.current_system_prompt_runtime_cache"
            action={
              <Button
                variant="outline"
                size="sm"
                className={ac('ghost mini')}
                disabled={systemPrompt.loading}
                onClick={() => void systemPrompt.reload()}
              >
                <RefreshCw size={14} />
                {t('common.reload')}
              </Button>
            }
          >
            {systemPrompt.loading || !promptData ? (
              <Loading error={systemPrompt.error} />
            ) : subjectId && !promptData.content ? (
              <Empty text="identity.the_sprite_is_archived_and_has_no_running" />
            ) : (
              <>
                <div className={ac('system-prompt-facts')}>
                  <span>
                    <b>{(promptData.characters ?? 0).toLocaleString()}</b>
                    {t('identity.characters')}
                  </span>
                  <span>
                    <b>{promptData.lines ?? 0}</b>
                    {t('identity.lines')}
                  </span>
                  <em>{t('identity.read_only')}</em>
                  <em>{t('identity.no_tool_schema')}</em>
                </div>
                <DisclosureRow
                  className={ac('system-prompt-preview')}
                  summary={
                    <>
                      <span>{t('identity.show_full_system_prompt')}</span>
                      <small>{t('identity.select_and_copy_the_content_editing_is_disabled')}</small>
                    </>
                  }
                >
                  <pre tabIndex={0}>
                    <code>{promptData.content || ''}</code>
                  </pre>
                </DisclosureRow>
              </>
            )}
          </Panel>
        )}
      </div>
      <div className={ac('identity-column')}>
        {(subjectId || draft) && (
          <Panel
            className={ac('identity-template-card')}
            title="identity.system_prompt_template"
            note={
              subjectId
                ? 'identity.each_sprite_has_a_full_prompt_template_the'
                : 'identity.compose_the_prompt_from_read_only_section'
            }
          >
            {!promptData ? (
              <Loading error={systemPrompt.loading ? '' : systemPrompt.error} />
            ) : (
              <PromptTemplateEditor
                key={subjectId}
                data={promptData}
                draft={template}
                dirty={templateDirty}
                variant={subjectId ? 'sprite' : 'main'}
                descriptions={
                  subjectId
                    ? SPRITE_PROMPT_VARIABLE_DESCRIPTIONS
                    : SYSTEM_PROMPT_VARIABLE_DESCRIPTIONS
                }
                onDraftChange={(value) =>
                  updateDraft((current) => ({ ...current, template: value }))
                }
                onSave={saveTemplate}
                onRestoreInherited={subjectId ? undefined : restoreInherited}
                note={
                  subjectId
                    ? t(
                        subject.archived
                          ? 'identity.the_sprite_is_archived_the_template_is_saved'
                          : 'identity.after_saving_the_sprite_uses_the_new_template',
                      )
                    : undefined
                }
              />
            )}
          </Panel>
        )}
      </div>
    </div>
  )
}

function MainIdentity({
  draft,
  identityDirty,
  saved,
  saving,
  loadError,
  saveError,
  change,
  save,
}: IdentityProfileProps) {
  const { t } = useAdminI18n()
  if (!draft)
    return (
      <Panel
        title="common.identity_details"
        note="identity.saving_writes_directly_to_the_identity_file_and"
      >
        <Loading error={loadError} />
      </Panel>
    )
  return (
    <Panel
      title="common.identity_details"
      note="identity.saving_writes_directly_to_the_identity_file_and"
    >
      <div className={ac('identity-form')}>
        <Field
          label="identity.name"
          hint="identity.leave_blank_and_she_can_decide_what_to_be_called"
        >
          <Input
            value={draft.name || ''}
            placeholder={t('identity.not_named_yet')}
            onChange={(event) => change('name', event.target.value)}
          />
        </Field>
        <Field
          label="common.current_location"
          hint="identity.written_into_the_environment_context_and_the"
        >
          <Input
            value={draft.current_location || ''}
            onChange={(event) => change('current_location', event.target.value)}
          />
        </Field>
        <Field
          label="identity.personality_expression"
          hint="identity.describe_how_she_speaks_makes_choices_and_the"
        >
          <Textarea
            value={draft.personality || ''}
            placeholder={t('identity.describe_how_she_speaks_makes_choices_and_the')}
            onChange={(event) => change('personality', event.target.value)}
          />
        </Field>
      </div>
      {saveError && (
        <NoticeBanner tone="danger" role="alert">
          <TriangleAlert size={16} />
          <span>{saveError}</span>
        </NoticeBanner>
      )}
      {saved && (
        <NoticeBanner tone="success" role="status">
          {t('identity.identity_profile_and_system_prompt_cache')}
        </NoticeBanner>
      )}
      <div className={ac('panel-actions')}>
        <span className={ac('save-state ' + (identityDirty ? 'dirty' : ''))}>
          {t(identityDirty ? 'common.unsaved_changes' : 'common.identity_profile_is_synced')}
        </span>
        <Button
          variant="primary"
          className={ac('primary')}
          disabled={saving || !identityDirty}
          onClick={save}
        >
          <Save size={15} />
          {t(saving ? 'common.saving' : 'common.save_profile')}
        </Button>
      </div>
    </Panel>
  )
}
