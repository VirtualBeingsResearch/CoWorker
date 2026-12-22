import { Button, Input } from '@coworker/ui/primitives'
import { useState } from 'react'
import { TriangleAlert } from 'lucide-react'
import type { Json } from './settings/types'
import { t } from '../i18n/admin'
import { Field, useLoad, api, Panel, Empty } from './primitives'
import { formatDateTime } from '../lib/dateTime'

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
  const [open, setOpen] = useState(false)
  const [typed, setTyped] = useState('')
  const [done, setDone] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const close = () => {
    if (busy) return
    setOpen(false)
    setTyped('')
    setError('')
  }
  const submit = async () => {
    setBusy(true)
    setError('')
    try {
      await onConfirm()
      setOpen(false)
      setTyped('')
      setDone(t('操作已提交'))
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : t('请求失败'))
    } finally {
      setBusy(false)
    }
  }
  return (
    <article className="danger-card">
      <TriangleAlert size={20} />
      <div>
        <b>{t(title)}</b>
        <p>{t(description)}</p>
        {done && <small>{done}</small>}
      </div>
      <Button
        variant="danger"
        className="danger-outline"
        onClick={() => {
          setOpen(true)
          setDone('')
        }}
      >
        {t(button)}
      </Button>
      {open && (
        <div className="modal-layer">
          <div className="confirm-modal">
            <TriangleAlert size={28} />
            <h3>{t(title)}</h3>
            <p>{t(description)}</p>
            <Field label={t('输入“{{name}}”以确认', { name: confirmationName })}>
              <Input
                autoFocus
                disabled={busy}
                value={typed}
                onChange={(event) => setTyped(event.target.value)}
              />
            </Field>
            {error && <div className="notice error">{error}</div>}
            <div className="panel-actions">
              <Button variant="outline" className="ghost" disabled={busy} onClick={close}>
                {t('取消')}
              </Button>
              <button
                className="danger-solid"
                disabled={busy || !confirmationName || typed !== confirmationName}
                onClick={() => void submit()}
              >
                {busy ? t('正在执行…') : t(button)}
              </button>
            </div>
          </div>
        </div>
      )}
    </article>
  )
}

export function Maintenance({ confirmationName }: { confirmationName: string }) {
  const backups = useLoad(() => api<Json>('/api/admin/backups'), [])
  return (
    <div className="page-stack maintenance-page">
      <Panel
        title="应急备份"
        note="摘要恢复会把备份压缩后注入 inbox；完整恢复会替换当前短期上下文。"
      >
        <div className="record-list">
          {backups.data?.backups?.length ? (
            backups.data.backups.map((backup: Json) => (
              <article className="record" key={backup.filename}>
                <div>
                  <b>{backup.filename}</b>
                  <small>
                    {backup.timestamp ? formatDateTime(backup.timestamp) : t('时间未知')}
                    {' · '}
                    {t('{{count}} 条消息', { count: backup.message_count ?? '—' })}
                  </small>
                </div>
                <div className="row-actions">
                  <Button
                    variant="outline"
                    className="ghost"
                    onClick={async () => {
                      if (
                        confirm(
                          t('以摘要方式吸收备份 {{filename}}？', { filename: backup.filename }),
                        )
                      ) {
                        await api('/api/admin/backups/restore', {
                          method: 'POST',
                          body: JSON.stringify({ filename: backup.filename, mode: 'summarize' }),
                        })
                      }
                    }}
                  >
                    {t('摘要恢复')}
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
            <Empty text="当前没有应急备份。" />
          )}
        </div>
      </Panel>
      <Panel title="维护舱" note="重启会改变运行状态，因此需要明确确认。">
        <div className="danger-list">
          <DangerAction
            title="安全重启 Coworker"
            description="保存完整短期快照并重启进程。正在运行的 Bubble 会被取消，页面连接会短暂断开。"
            button="安全重启"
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
  const [open, setOpen] = useState(false)
  const [typed, setTyped] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const close = () => {
    if (busy) return
    setOpen(false)
    setTyped('')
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
      setTyped('')
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : t('请求失败'))
    } finally {
      setBusy(false)
    }
  }
  return (
    <>
      <Button variant="danger" className="danger-outline" onClick={() => setOpen(true)}>
        {t('完整恢复')}
      </Button>
      {open && (
        <div className="modal-layer">
          <div className="confirm-modal">
            <TriangleAlert size={28} />
            <h3>{t('完整恢复备份')}</h3>
            <p>{t('用 {{filename}} 替换当前短期上下文；现有上下文会被覆盖。', { filename })}</p>
            <Field label={t('输入“{{name}}”以确认', { name: confirmationName })}>
              <Input
                autoFocus
                disabled={busy}
                value={typed}
                onChange={(event) => setTyped(event.target.value)}
              />
            </Field>
            {error && <div className="notice error">{error}</div>}
            <div className="panel-actions">
              <Button variant="outline" className="ghost" disabled={busy} onClick={close}>
                {t('取消')}
              </Button>
              <button
                className="danger-solid"
                disabled={busy || !confirmationName || typed !== confirmationName}
                onClick={() => void restore()}
              >
                {busy ? t('正在恢复…') : t('完整恢复')}
              </button>
            </div>
          </div>
        </div>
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
  const [open, setOpen] = useState(false)
  const [typed, setTyped] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const close = () => {
    if (busy) return
    setOpen(false)
    setTyped('')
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
      setTyped('')
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : t('请求失败'))
    } finally {
      setBusy(false)
    }
  }
  return (
    <>
      <Button variant="danger" className="danger-outline" onClick={() => setOpen(true)}>
        {t('删除')}
      </Button>
      {open && (
        <div className="modal-layer">
          <div className="confirm-modal">
            <TriangleAlert size={28} />
            <h3>{t('删除应急备份')}</h3>
            <p>{t('永久删除 {{filename}}；删除后无法再从这份备份恢复。', { filename })}</p>
            <Field label={t('输入“{{name}}”以确认', { name: confirmationName })}>
              <Input
                autoFocus
                disabled={busy}
                value={typed}
                onChange={(event) => setTyped(event.target.value)}
              />
            </Field>
            {error && <div className="notice error">{error}</div>}
            <div className="panel-actions">
              <Button variant="outline" className="ghost" disabled={busy} onClick={close}>
                {t('取消')}
              </Button>
              <button
                className="danger-solid"
                disabled={busy || !confirmationName || typed !== confirmationName}
                onClick={() => void remove()}
              >
                {busy ? t('正在删除…') : t('删除')}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  )
}
