import { adminClass } from './classes.js'
import { CopyButton, KeyValueList, NoticeBanner, SectionCard } from '../patterns/index.js'
import { Button, Field, FileInput, SecretInput, useToast } from '../primitives/index.js'
import { useEffect, useRef, useState, type FormEvent } from 'react'
import type { HumanImIdentity, ImAdminApi, Translate } from './model.js'

const backupErrors = new Set([
  'identity_passphrase_invalid',
  'identity_backup_invalid',
  'identity_backup_busy',
  'human_identity_missing',
  'human_identity_invalid',
  'human_identity_exists',
  'human_identity_mismatch',
])

export function IdentityBackupPanel({
  api,
  t,
  local,
  restore,
  onRestored,
}: {
  api: ImAdminApi
  t: Translate
  local?: HumanImIdentity
  restore: boolean
  onRestored: () => void
}) {
  const lifetime = useRef<AbortController | null>(null)
  const notify = useToast()
  const [busy, setBusy] = useState(false)
  const [passphrase, setPassphrase] = useState('')
  const [confirmPassphrase, setConfirmPassphrase] = useState('')
  const [passphraseError, setPassphraseError] = useState('')
  const [confirmError, setConfirmError] = useState('')
  const [status, setStatus] = useState('')
  const [error, setError] = useState('')
  // `form.reset()` clears the hidden input but cannot reach the displayed
  // file name inside the shared field, so restore remounts it.
  const [fileFieldKey, setFileFieldKey] = useState(0)
  useEffect(() => {
    const controller = new AbortController()
    lifetime.current = controller
    return () => controller.abort()
  }, [])

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const signal = lifetime.current?.signal
    if (!signal || busy) return
    setPassphraseError('')
    setConfirmError('')
    setStatus('')
    setError('')
    if (!restore) {
      if (passphrase.length < 12) {
        setPassphraseError(t('backup.passphraseTooShort'))
        return
      }
      if (passphrase !== confirmPassphrase) {
        setConfirmError(t('backup.passphraseMismatch'))
        return
      }
    }
    const form = event.currentTarget
    const values = new FormData(form)
    setBusy(true)
    try {
      if (restore) {
        const file = values.get('backup')
        if (!(file instanceof File) || !file.size || file.size > 64 * 1024)
          throw new Error('identity_backup_invalid')
        await api.invoke(
          'identity.restore',
          { bundle: (await file.text()).trim(), passphrase },
          signal,
        )
        if (signal.aborted) return
        form.reset()
        setPassphrase('')
        setFileFieldKey((key) => key + 1)
        onRestored()
      } else {
        const { bundle } = await api.invoke<{ bundle: string }>(
          'identity.backup',
          { passphrase },
          signal,
        )
        if (signal.aborted) return
        const url = URL.createObjectURL(new Blob([bundle], { type: 'application/octet-stream' }))
        const download = document.createElement('a')
        download.href = url
        download.download = 'coworker-im-identity.cwim'
        download.click()
        window.setTimeout(() => URL.revokeObjectURL(url), 1000)
        form.reset()
        setPassphrase('')
        setConfirmPassphrase('')
        setStatus('backup.exported')
        notify({ message: t('backup.exported') })
      }
    } catch (failure) {
      if (!signal.aborted) {
        const code = failure instanceof Error ? failure.message : ''
        setError(backupErrors.has(code) ? code : 'unavailable')
      }
    } finally {
      if (!signal.aborted) setBusy(false)
    }
  }

  return (
    <>
      {!restore && local && (
        <SectionCard
          className={adminClass('admin-surface cwg-card')}
          title={t('backup.identityTitle')}
          description={t('backup.identityHelp')}
        >
          <KeyValueList
            entries={[
              {
                id: 'nodeId',
                term: t('pairing.nodeId'),
                value: (
                  <span className={adminClass('cwim-kv-copy')}>
                    <bdi>{local.nodeId}</bdi>
                    <CopyButton
                      iconOnly
                      size="sm"
                      variant="ghost"
                      value={local.nodeId}
                      label={t('governance.copyId')}
                      copiedLabel={t('copy.copied')}
                      failedLabel={t('copy.failed')}
                      onCopied={() => notify({ message: t('governance.copiedId') })}
                    />
                  </span>
                ),
              },
              {
                id: 'actorId',
                term: t('pairing.actorId'),
                value: <bdi>{local.actorId}</bdi>,
              },
              ...(local.endpoint
                ? [
                    {
                      id: 'endpoint',
                      term: t('pairing.endpoint'),
                      value: <bdi>{local.endpoint}</bdi>,
                    },
                  ]
                : []),
            ]}
          />
        </SectionCard>
      )}
      <SectionCard
        className={adminClass('admin-surface cwg-card')}
        title={t(restore ? 'backup.restore' : 'backup.title')}
        description={t(restore ? 'backup.restoreHelp' : 'backup.exportHelp')}
      >
        <form
          className={adminClass('cwim-compose')}
          noValidate={!restore}
          onSubmit={(event) => void submit(event)}
        >
          {restore && (
            <Field label={t('backup.file')} required>
              {(control) => (
                <FileInput
                  key={fileFieldKey}
                  id={control.id}
                  aria-describedby={control['aria-describedby']}
                  name="backup"
                  accept=".cwim"
                  required
                  browseLabel={t('backup.choose')}
                />
              )}
            </Field>
          )}
          <div className={adminClass('cwim-grid')}>
            <Field
              label={t('backup.passphrase')}
              required
              hint={!restore ? t('backup.passphraseHint') : undefined}
              error={passphraseError || undefined}
            >
              {(control) => (
                <SecretInput
                  {...control}
                  name="passphrase"
                  value={passphrase}
                  onChange={(event) => {
                    setPassphrase(event.currentTarget.value)
                    if (passphraseError) setPassphraseError('')
                    if (confirmError) setConfirmError('')
                  }}
                  minLength={restore ? undefined : 12}
                  maxLength={256}
                  autoComplete={restore ? 'current-password' : 'new-password'}
                  showLabel={t('backup.passphraseShow')}
                  hideLabel={t('backup.passphraseHide')}
                  clearLabel={t('backup.passphraseClear')}
                  onClear={() => setPassphrase('')}
                />
              )}
            </Field>
            {!restore && (
              <Field
                label={t('backup.confirmPassphrase')}
                required
                error={confirmError || undefined}
              >
                {(control) => (
                  <SecretInput
                    {...control}
                    name="confirmPassphrase"
                    value={confirmPassphrase}
                    onChange={(event) => {
                      setConfirmPassphrase(event.currentTarget.value)
                      if (confirmError) setConfirmError('')
                    }}
                    minLength={12}
                    maxLength={256}
                    autoComplete="new-password"
                    showLabel={t('backup.passphraseShow')}
                    hideLabel={t('backup.passphraseHide')}
                    clearLabel={t('backup.passphraseClear')}
                    onClear={() => setConfirmPassphrase('')}
                  />
                )}
              </Field>
            )}
          </div>
          {error && (
            <NoticeBanner tone="danger" role="alert">
              {t(`backup.error.${error}`)}
            </NoticeBanner>
          )}
          {status && (
            <NoticeBanner tone="success" role="status">
              {t(status)}
            </NoticeBanner>
          )}
          <div className={adminClass('cwim-compose-footer')}>
            <Button
              type="submit"
              variant="primary"
              disabled={busy || !passphrase || (!restore && !confirmPassphrase)}
            >
              {t(restore ? 'backup.restore' : 'backup.export')}
            </Button>
          </div>
        </form>
      </SectionCard>
    </>
  )
}
