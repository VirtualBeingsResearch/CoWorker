import { SettingsRow } from '@coworker/ui/patterns'
import { Button, FileInput, Input } from '@coworker/ui/primitives'
import { useEffect, useRef, useState, type FormEvent } from 'react'
import type { ImApi } from './api.js'
import type { Translate } from './index.js'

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
  restore,
  onRestored,
}: {
  api: ImApi
  t: Translate
  restore: boolean
  onRestored: () => void
}) {
  const lifetime = useRef<AbortController | null>(null)
  const [busy, setBusy] = useState(false)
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
    const form = event.currentTarget
    const values = new FormData(form)
    const passphrase = values.get('passphrase')
    setBusy(true)
    setStatus('')
    setError('')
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
        setStatus('backup.exported')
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
    <details className="cwim-card cwim-backup" open={restore || undefined}>
      <summary>{t(restore ? 'backup.restore' : 'backup.title')}</summary>
      <form className="cwim-compose" onSubmit={(event) => void submit(event)}>
        <p className="cwim-muted">{t(restore ? 'backup.restoreHelp' : 'backup.exportHelp')}</p>
        {restore && (
          <SettingsRow className="cwim-field" label={t('backup.file')}>
            <FileInput
              key={fileFieldKey}
              name="backup"
              accept=".cwim"
              required
              browseLabel={t('backup.choose')}
            />
          </SettingsRow>
        )}
        <SettingsRow className="cwim-field" label={t('backup.passphrase')}>
          <Input
            type="password"
            name="passphrase"
            minLength={restore ? undefined : 12}
            maxLength={256}
            required
            autoComplete={restore ? 'current-password' : 'new-password'}
          />
        </SettingsRow>
        <div className="cwim-compose-footer">
          <Button type="submit" disabled={busy}>
            {t(restore ? 'backup.restore' : 'backup.export')}
          </Button>
          {error && (
            <p role="alert" className="cwim-error">
              {t(`backup.error.${error}`)}
            </p>
          )}
          {status && <p role="status">{t(status)}</p>}
        </div>
      </form>
    </details>
  )
}
