import { ac } from './adminStyles'
import { Button } from '@coworker/ui/primitives'
import { ConfirmDialog, useConfirm } from '@coworker/ui/patterns'
import { useState } from 'react'
import { TriangleAlert } from 'lucide-react'
import type { Json } from './settings/types'
import { useAdminI18n } from '../i18n/admin'
import { useLoad, api, Panel, Empty } from './primitives'
import { useDateTime } from '../lib/DateTimeContext'

export function DangerAction({
  title,
  description,
  button,
  confirmationName,
  onConfirm,
}: {
  title: string
  description: string
  button: string
  confirmationName: string
  onConfirm: () => Promise<void>
}) {
  const { t } = useAdminI18n()
  const [open, setOpen] = useState(false)
  const [done, setDone] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const close = () => {
    if (busy) return
    setOpen(false)
    setError('')
  }
  const submit = async () => {
    setBusy(true)
    setError('')
    try {
      await onConfirm()
      setOpen(false)
      setDone(t('runtime.action_submitted'))
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : t('runtime.request_failed'))
    } finally {
      setBusy(false)
    }
  }
  return (
    <article className={ac('danger-card')}>
      <TriangleAlert size={20} />
      <div>
        <b>{t(title)}</b>
        <p>{t(description)}</p>
        {done && <small>{done}</small>}
      </div>
      <Button
        variant="danger"
        className={ac('danger-outline')}
        onClick={() => {
          setOpen(true)
          setDone('')
        }}
      >
        {t(button)}
      </Button>
      {open && (
        <ConfirmDialog
          title={t(title)}
          description={t(description)}
          tone="danger"
          confirmLabel={t(button)}
          cancelLabel={t('common.cancel')}
          busy={busy}
          error={error}
          confirmInput={{
            expected: confirmationName,
            label: t('runtime.type_name_to_confirm', { name: confirmationName }),
          }}
          onConfirm={() => void submit()}
          onDismiss={close}
        />
      )}
    </article>
  )
}

export function Maintenance({ confirmationName }: { confirmationName: string }) {
  const { formatDateTime } = useDateTime()
  const { t } = useAdminI18n()
  const backups = useLoad(() => api<Json>('/api/admin/backups'), [])
  const request = useConfirm()
  return (
    <div className={ac('page-stack maintenance-page')}>
      <Panel
        title="runtime.emergency_backups"
        note="runtime.summary_restore_injects_a_compressed_backup"
      >
        <div className={ac('record-list')}>
          {backups.data?.backups?.length ? (
            backups.data.backups.map((backup: Json) => (
              <article className={ac('record')} key={backup.filename}>
                <div>
                  <b>{backup.filename}</b>
                  <small>
                    {backup.timestamp ? formatDateTime(backup.timestamp) : t('common.unknown_time')}
                    {' · '}
                    {t('common.count_messages', { count: backup.message_count ?? '—' })}
                  </small>
                </div>
                <div className={ac('row-actions')}>
                  <Button
                    variant="outline"
                    className={ac('ghost')}
                    onClick={() => {
                      void request({
                        title: t('runtime.absorb_backup_filename_as_a_summary', {
                          filename: backup.filename,
                        }),
                        tone: 'primary',
                        confirmLabel: t('runtime.restore_summary'),
                        onConfirm: async () => {
                          await api('/api/admin/backups/restore', {
                            method: 'POST',
                            body: JSON.stringify({
                              filename: backup.filename,
                              mode: 'summarize',
                            }),
                          })
                        },
                      })
                    }}
                  >
                    {t('runtime.restore_summary')}
                  </Button>
                  <BackupFullRestore
                    filename={backup.filename}
                    confirmationName={confirmationName}
                  />
                  <BackupDelete
                    filename={backup.filename}
                    confirmationName={confirmationName}
                    onDeleted={() =>
                      backups.setData((current) =>
                        current
                          ? {
                              ...current,
                              backups: current.backups.filter(
                                (item: Json) => item.filename !== backup.filename,
                              ),
                            }
                          : current,
                      )
                    }
                  />
                </div>
              </article>
            ))
          ) : (
            <Empty text="runtime.there_are_no_emergency_backups" />
          )}
        </div>
      </Panel>
      <Panel
        title="runtime.maintenance"
        note="runtime.restarting_changes_runtime_state_so_it_requires"
      >
        <div className={ac('danger-list')}>
          <DangerAction
            title="runtime.safely_restart_coworker"
            description="runtime.save_a_full_short_term_snapshot_and_restart_the"
            button="runtime.safe_restart"
            confirmationName={confirmationName}
            onConfirm={() =>
              api('/api/admin/restart', {
                method: 'POST',
                body: JSON.stringify({ confirm_name: confirmationName }),
              })
            }
          />
        </div>
      </Panel>
    </div>
  )
}

function BackupFullRestore({
  filename,
  confirmationName,
}: {
  filename: string
  confirmationName: string
}) {
  const { t } = useAdminI18n()
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const close = () => {
    if (busy) return
    setOpen(false)
    setError('')
  }
  const restore = async () => {
    setBusy(true)
    setError('')
    try {
      await api('/api/admin/backups/restore', {
        method: 'POST',
        body: JSON.stringify({ filename, mode: 'full', confirm_name: confirmationName }),
      })
      setOpen(false)
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : t('runtime.request_failed'))
    } finally {
      setBusy(false)
    }
  }
  return (
    <>
      <Button variant="danger" className={ac('danger-outline')} onClick={() => setOpen(true)}>
        {t('runtime.full_restore')}
      </Button>
      {open && (
        <ConfirmDialog
          title={t('runtime.restore_full_backup')}
          description={t('runtime.replace_current_short_term_context_with', { filename })}
          tone="danger"
          confirmLabel={t('runtime.full_restore')}
          cancelLabel={t('common.cancel')}
          busy={busy}
          error={error}
          confirmInput={{
            expected: confirmationName,
            label: t('runtime.type_name_to_confirm', { name: confirmationName }),
          }}
          onConfirm={() => void restore()}
          onDismiss={close}
        />
      )}
    </>
  )
}

function BackupDelete({
  filename,
  confirmationName,
  onDeleted,
}: {
  filename: string
  confirmationName: string
  onDeleted: () => void
}) {
  const { t } = useAdminI18n()
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const close = () => {
    if (busy) return
    setOpen(false)
    setError('')
  }
  const remove = async () => {
    setBusy(true)
    setError('')
    try {
      await api(`/api/admin/backups/${encodeURIComponent(filename)}`, {
        method: 'DELETE',
        body: JSON.stringify({ confirm_name: confirmationName }),
      })
      onDeleted()
      setOpen(false)
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : t('runtime.request_failed'))
    } finally {
      setBusy(false)
    }
  }
  return (
    <>
      <Button variant="danger" className={ac('danger-outline')} onClick={() => setOpen(true)}>
        {t('common.delete')}
      </Button>
      {open && (
        <ConfirmDialog
          title={t('runtime.delete_emergency_backup')}
          description={t('runtime.permanently_delete_filename_this_backup_cannot', { filename })}
          tone="danger"
          confirmLabel={t('common.delete')}
          cancelLabel={t('common.cancel')}
          busy={busy}
          error={error}
          confirmInput={{
            expected: confirmationName,
            label: t('runtime.type_name_to_confirm', { name: confirmationName }),
          }}
          onConfirm={() => void remove()}
          onDismiss={close}
        />
      )}
    </>
  )
}
