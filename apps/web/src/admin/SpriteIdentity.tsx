import { ac } from './adminStyles'
/** The profile fields for a sprite on the shared, subject-scoped identity page. */
import { Button, Input, Textarea } from '@coworker/ui/primitives'
import { Save, TriangleAlert } from 'lucide-react'
import { Field, Loading, Panel } from './primitives'
import { useAdminI18n } from '../i18n/admin'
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
  const { t } = useAdminI18n()
  return (
    <Panel
      title="common.identity_details"
      note={
        archived
          ? 'sprites.the_sprite_is_archived_changes_are_saved_and'
          : 'sprites.saving_updates_the_sprites_profile_and'
      }
    >
      {!draft ? (
        <Loading error={loadError} />
      ) : (
        <div className={ac('identity-form')}>
          <Field label="sprites.name" hint="sprites.name_it_as_a_real_living_being_unique_not_the">
            <Input
              value={draft.name || ''}
              maxLength={32}
              onChange={(event) => change('name', event.target.value)}
            />
          </Field>
          <Field label="sprites.scope">
            <Input
              value={draft.role || ''}
              maxLength={200}
              onChange={(event) => change('role', event.target.value)}
            />
          </Field>
          <Field label="sprites.overlay" hint="sprites.placed_first_in_the_default_template_how_it">
            <Textarea
              value={draft.system_prompt_overlay || ''}
              maxLength={16000}
              placeholder={t('sprites.e_g_only_responsible_for_backend_api_monitoring')}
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
          {t('sprites.identity_and_prompt_are_up_to_date')}
        </NoticeBanner>
      )}
      <div className={ac('panel-actions')}>
        <span className={ac('save-state ' + (identityDirty ? 'dirty' : ''))}>
          {t(identityDirty ? 'common.unsaved_changes' : 'common.identity_profile_is_synced')}
        </span>
        <Button
          variant="primary"
          className={ac('primary')}
          disabled={saving || !identityDirty || !draft?.name.trim() || !draft?.role?.trim()}
          onClick={save}
        >
          <Save size={15} />
          {t(saving ? 'common.saving' : 'common.save_profile')}
        </Button>
      </div>
    </Panel>
  )
}
