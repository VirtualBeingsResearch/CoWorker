import { Button, Input, Textarea, DisclosureRow } from '@coworker/ui/primitives'
import { NoticeBanner, useConfirm } from '@coworker/ui/patterns'
import { useState, useEffect, useMemo, useRef } from 'react'
import { TriangleAlert, Save, RefreshCw } from 'lucide-react'
import { type AdminIdentity } from './AdminLogin'
import { t, useAdminI18n } from '../i18n/admin'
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
  IDENTITY: '姓名、位置与人格身份',
  ENVIRONMENT: '操作系统、Node.js 运行时、目录与时区',
  INSTINCTS: '内置本能与新生指引',
  GUIDELINES: '通用行为与记忆指引',
  LANGUAGE_POLICY: '参与者回复语言策略',
  THINKING: 'thinking.md 中的可选思维内容',
  CHANNELS: '当前信道的可选操作指引',
  SKILLS: '已加载 Skill 的可选注册表',
  PALACES: '已加载 Palace 的可选注册表',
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
  const { language } = useAdminI18n()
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
        title: t('当前页面有未保存修改，确定离开？'),
        tone: 'primary',
        confirmLabel: t('离开'),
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
        ? spriteErrorText(error, t('保存失败'))
        : error instanceof Error
          ? error.message
          : t('保存失败')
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
    <div className="identity-page">
      {subject.unavailable && (
        <NoticeBanner tone="danger" role="alert" className="identity-unavailable">
          {t('web.hub.sprite_unavailable')}
        </NoticeBanner>
      )}
      <div className="identity-column">
        {subjectId ? (
          <SpriteIdentitySubject archived={subject.archived} {...profileProps} />
        ) : (
          <MainIdentity {...profileProps} />
        )}
        {(subjectId || draft) && (
          <Panel
            className="identity-prompt-cache"
            title="当前 System Prompt（运行缓存）"
            action={
              <Button
                variant="outline"
                size="sm"
                className="ghost mini"
                disabled={systemPrompt.loading}
                onClick={() => void systemPrompt.reload()}
              >
                <RefreshCw size={14} />
                {t('重新读取')}
              </Button>
            }
          >
            {systemPrompt.loading || !promptData ? (
              <Loading error={systemPrompt.error} />
            ) : subjectId && !promptData.content ? (
              <Empty text="精灵已归档，没有运行中的提示词；可在上方模板编辑器的「预览最终 Prompt」查看渲染效果。" />
            ) : (
              <>
                <div className="system-prompt-facts">
                  <span>
                    <b>{(promptData.characters ?? 0).toLocaleString()}</b>
                    {t('字符')}
                  </span>
                  <span>
                    <b>{promptData.lines ?? 0}</b>
                    {t('行')}
                  </span>
                  <em>{t('只读')}</em>
                  <em>{t('不含工具 Schema')}</em>
                </div>
                <DisclosureRow
                  className="system-prompt-preview"
                  summary={
                    <>
                      <span>{t('展开完整 System Prompt')}</span>
                      <small>{t('内容可选择复制，但不能在这里编辑')}</small>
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
      <div className="identity-column">
        {(subjectId || draft) && (
          <Panel
            className="identity-template-card"
            title="System Prompt 模板"
            note={
              subjectId
                ? '每个精灵有完整的提示词模板；默认布局把专属定位放在最前。可随时切换预览最终效果。'
                : '通过只读分段变量组合 Prompt；自定义正文和方括号标题会原样保留。保存后需要安全重启。'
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
                          ? '精灵已归档：模板会保存，唤醒后才使用。'
                          : '保存后精灵从下一轮起使用新模板。',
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
  if (!draft)
    return (
      <Panel
        title="身份信息"
        note="保存会直接写入身份文件，并立即刷新 System Prompt 缓存以保持一致；后续推理将使用新身份。"
      >
        <Loading error={loadError} />
      </Panel>
    )
  return (
    <Panel
      title="身份信息"
      note="保存会直接写入身份文件，并立即刷新 System Prompt 缓存以保持一致；后续推理将使用新身份。"
    >
      <div className="identity-form">
        <Field label="姓名" hint="留空时，她可以自己决定称呼。">
          <Input
            value={draft.name || ''}
            placeholder={t('尚未命名')}
            onChange={(event) => change('name', event.target.value)}
          />
        </Field>
        <Field label="现居地" hint="写入环境上下文与生命体主页档案">
          <Input
            value={draft.current_location || ''}
            onChange={(event) => change('current_location', event.target.value)}
          />
        </Field>
        <Field label="人格与表达方式" hint="描述她如何说话、如何做选择，以及希望保持的边界。">
          <Textarea
            value={draft.personality || ''}
            placeholder={t('描述她如何说话、如何做选择，以及希望保持的边界。')}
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
          {t('身份档案与 System Prompt 缓存已同步更新。')}
        </NoticeBanner>
      )}
      <div className="panel-actions">
        <span className={'save-state ' + (identityDirty ? 'dirty' : '')}>
          {t(identityDirty ? '有未保存修改' : '身份档案已同步')}
        </span>
        <Button
          variant="primary"
          className="primary"
          disabled={saving || !identityDirty}
          onClick={save}
        >
          <Save size={15} />
          {t(saving ? '正在保存…' : '保存档案')}
        </Button>
      </div>
    </Panel>
  )
}
