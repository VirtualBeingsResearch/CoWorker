/**
 * The identity page of one sprite: focused on the three fields that define a
 * sprite (name, role, and prompt overlay) plus its full prompt template and
 * live rendered preview.
 */
import { useEffect, useRef, useState } from 'react'
import { FileText, RefreshCw, Save, TriangleAlert } from 'lucide-react'
import { Empty, Field, Loading, Panel, api, useLoad } from './primitives'
import {
  PromptTemplateEditor,
  type PromptSectionPreview,
  type PromptTemplateData,
} from './PromptTemplateEditor'
import { SPRITE_PROMPT_VARIABLE_DESCRIPTIONS, spriteApiPath } from './sprites'
import { spriteErrorText } from './spriteWording'
import { t } from '../i18n/admin'

type SpriteIdentityView = {
  name: string
  role: string
  system_prompt_overlay: string
}

type SpritePromptView = PromptTemplateData & {
  mandatory_variables: string[]
  section_previews: PromptSectionPreview[]
}

const IDENTITY_KEYS = ['name', 'role', 'system_prompt_overlay'] as const

export function SpriteIdentitySubject({
  id,
  archived,
  onDirtyChange,
}: {
  id: string
  archived: boolean
  onDirtyChange: (dirty: boolean) => void
}) {
  const identity = useLoad(() => api<SpriteIdentityView>(spriteApiPath(id, 'identity')), [id])
  const systemPrompt = useLoad(
    () => api<SpritePromptView>(spriteApiPath(id, 'system-prompt')),
    [id],
  )
  const [draft, setDraft] = useState<SpriteIdentityView | null>(null)
  const [saved, setSaved] = useState(false)
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState('')
  const [promptDirty, setPromptDirty] = useState(false)
  useEffect(() => {
    if (!identity.data) return
    setDraft({
      name: identity.data.name || '',
      role: identity.data.role || '',
      system_prompt_overlay: identity.data.system_prompt_overlay || '',
    })
  }, [identity.data])
  const storedIdentity = identity.data
  const identityDirty = Boolean(
    storedIdentity &&
    draft &&
    IDENTITY_KEYS.some((key) => (draft[key] || '') !== (storedIdentity[key] || '')),
  )
  const dirtyCallback = useRef(onDirtyChange)
  dirtyCallback.current = onDirtyChange
  useEffect(() => {
    dirtyCallback.current(identityDirty || promptDirty)
  }, [identityDirty, promptDirty])
  const save = async () => {
    if (!draft || !identityDirty || saving) return
    setSaving(true)
    setSaved(false)
    setSaveError('')
    try {
      await api(spriteApiPath(id, 'identity'), { method: 'PUT', body: JSON.stringify(draft) })
      setSaved(true)
      await Promise.all([identity.reload(), systemPrompt.reload()])
    } catch (error) {
      setSaveError(spriteErrorText(error, t('保存失败')))
    } finally {
      setSaving(false)
    }
  }
  const promptData = systemPrompt.data
  const saveTemplate = async (template: string) => {
    await api(spriteApiPath(id, 'system-prompt'), {
      method: 'PUT',
      body: JSON.stringify({ template }),
    })
    await systemPrompt.reload()
  }
  return (
    <>
      <Panel
        title="身份信息"
        note={
          archived
            ? '精灵已归档：修改会保存，唤醒后才生效。'
            : '保存会立即更新精灵档案并刷新提示词；精灵从下一轮起生效。'
        }
      >
        {identity.loading || !draft ? (
          <Loading error={identity.error} />
        ) : (
          <div className="identity-form">
            <Field label="名字" hint="像给一个真实的生命体取名：唯一、不与主线同名，也不占用地址。">
              <input
                value={draft.name}
                maxLength={32}
                onChange={(event) => {
                  setSaved(false)
                  setDraft({ ...draft, name: event.target.value })
                }}
              />
            </Field>
            <Field label="职责">
              <input
                value={draft.role}
                maxLength={200}
                onChange={(event) => {
                  setSaved(false)
                  setDraft({ ...draft, role: event.target.value })
                }}
              />
            </Field>
            <Field
              label="专属定位（Overlay）"
              hint="默认模板中会放在最前面，定义它的工作方式、领域口径或特别约定。"
            >
              <textarea
                value={draft.system_prompt_overlay}
                maxLength={16000}
                placeholder={t('例如：只负责后端接口巡检，回复尽量给可直接执行的排查命令。')}
                onChange={(event) => {
                  setSaved(false)
                  setDraft({ ...draft, system_prompt_overlay: event.target.value })
                }}
              />
            </Field>
          </div>
        )}
        {saveError && (
          <div className="notice error" role="alert">
            <TriangleAlert size={16} />
            <span>{saveError}</span>
          </div>
        )}
        {saved && <div className="notice success">{t('身份档案与提示词已同步更新。')}</div>}
        <div className="panel-actions">
          <span className={'save-state ' + (identityDirty ? 'dirty' : '')}>
            {t(identityDirty ? '有未保存修改' : '身份档案已同步')}
          </span>
          <button
            className="primary"
            disabled={saving || !identityDirty || !draft?.name.trim() || !draft?.role.trim()}
            onClick={() => void save()}
          >
            <Save size={15} />
            {t(saving ? '正在保存…' : '保存档案')}
          </button>
        </div>
      </Panel>
      <Panel
        title="System Prompt 模板"
        note="每个精灵有完整的提示词模板；默认布局把专属定位放在最前。可随时切换预览最终效果。"
      >
        {systemPrompt.loading || !promptData ? (
          <Loading error={systemPrompt.error} />
        ) : (
          <PromptTemplateEditor
            data={promptData}
            variant="sprite"
            descriptions={SPRITE_PROMPT_VARIABLE_DESCRIPTIONS}
            onDirtyChange={setPromptDirty}
            onSave={saveTemplate}
            note={
              archived
                ? t('精灵已归档：模板会保存，唤醒后才使用。')
                : t('保存后精灵从下一轮起使用新模板。')
            }
          />
        )}
      </Panel>
      <Panel
        title="当前 System Prompt"
        note="只读展示精灵当前运行中的提示词；不包含工具 Schema 或短期上下文。"
        action={
          <button
            className="ghost mini"
            disabled={systemPrompt.loading}
            onClick={() => void systemPrompt.reload()}
          >
            <RefreshCw size={14} />
            {t('重新读取')}
          </button>
        }
      >
        {systemPrompt.loading || !promptData ? (
          <Loading error={systemPrompt.error} />
        ) : promptData.content ? (
          <>
            <div className="system-prompt-facts">
              <span>
                <b>{promptData.characters ?? 0}</b>
                {t('字符')}
              </span>
              <span>
                <b>{promptData.lines ?? 0}</b>
                {t('行')}
              </span>
              <em>{t('只读')}</em>
            </div>
            <details className="system-prompt-preview">
              <summary>
                <FileText size={16} />
                <span>{t('展开完整 System Prompt')}</span>
                <small>{t('内容可选择复制，但不能在这里编辑')}</small>
              </summary>
              <pre tabIndex={0}>
                <code>{promptData.content}</code>
              </pre>
            </details>
          </>
        ) : (
          <Empty text="精灵已归档，没有运行中的提示词；可在上方模板编辑器的「预览最终 Prompt」查看渲染效果。" />
        )}
      </Panel>
    </>
  )
}
