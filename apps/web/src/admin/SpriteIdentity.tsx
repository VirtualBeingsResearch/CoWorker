/** The profile fields for a sprite on the shared, subject-scoped identity page. */
import { Button, Input, Textarea } from '@coworker/ui/primitives'
import { Save, TriangleAlert } from 'lucide-react'
import { Field, Loading, Panel } from './primitives'
import { t } from '../i18n/admin'
import { NoticeBanner } from '@coworker/ui/patterns'

export type IdentityFields = {
  name: string
  current_location?: string
  personality?: string
  role?: string
  system_prompt_overlay?: string
}

export type IdentityProfileProps = {
  draft: IdentityFields | null
  identityDirty: boolean
  saved: boolean
  saving: boolean
  loadError: string
  saveError: string
  change: (field: keyof IdentityFields, value: string) => void
  save: () => void
}

export function SpriteIdentitySubject({
  archived,
  draft,
  identityDirty,
  saved,
  saving,
  loadError,
  saveError,
  change,
  save,
}: IdentityProfileProps & { archived: boolean }) {
  return (
    <Panel
      title="身份信息"
      note={
        archived
          ? '精灵已归档：修改会保存，唤醒后才生效。'
          : '保存会立即更新精灵档案并刷新提示词；精灵从下一轮起生效。'
      }
    >
      {!draft ? (
        <Loading error={loadError} />
      ) : (
        <div className="identity-form">
          <Field label="名字" hint="像给一个真实的生命体取名：唯一、不与主线同名，也不占用地址。">
            <Input
              value={draft.name || ''}
              maxLength={32}
              onChange={(event) => change('name', event.target.value)}
            />
          </Field>
          <Field label="职责">
            <Input
              value={draft.role || ''}
              maxLength={200}
              onChange={(event) => change('role', event.target.value)}
            />
          </Field>
          <Field
            label="专属定位（Overlay）"
            hint="默认模板中会放在最前面，定义它的工作方式、领域口径或特别约定。"
          >
            <Textarea
              value={draft.system_prompt_overlay || ''}
              maxLength={16000}
              placeholder={t('例如：只负责后端接口巡检，回复尽量给可直接执行的排查命令。')}
              onChange={(event) => change('system_prompt_overlay', event.target.value)}
            />
          </Field>
        </div>
      )}
      {saveError && (
        <NoticeBanner tone="danger" role="alert">
          <TriangleAlert size={16} />
          <span>{saveError}</span>
        </NoticeBanner>
      )}
      {saved && (
        <NoticeBanner tone="success" role="status">
          {t('身份档案与提示词已同步更新。')}
        </NoticeBanner>
      )}
      <div className="panel-actions">
        <span className={'save-state ' + (identityDirty ? 'dirty' : '')}>
          {t(identityDirty ? '有未保存修改' : '身份档案已同步')}
        </span>
        <Button
          variant="primary"
          className="primary"
          disabled={saving || !identityDirty || !draft?.name.trim() || !draft?.role?.trim()}
          onClick={save}
        >
          <Save size={15} />
          {t(saving ? '正在保存…' : '保存档案')}
        </Button>
      </div>
    </Panel>
  )
}
