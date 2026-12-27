import { Bot, Plus, RadioTower, Trash2 } from 'lucide-react'
import { Drawer, useConfirm } from '@coworker/ui/patterns'
import {
  Button,
  EmptyState,
  Field,
  IconButton,
  Input,
  SecretInput,
  Switch,
  Tag,
  useToast,
} from '@coworker/ui/primitives'
import { useMemo, useState } from 'react'

import { t } from '../../../i18n/admin'
import {
  defaultWeComDisplayName,
  generateWeComInstanceId,
  WECOM_INSTANCE_ID_PATTERN,
} from '../wecomInstanceId'
import type { Json, SettingsPanelProps } from '../types'

function secretPath(instanceId: string) {
  return `wecom.bots.${instanceId}.secret`
}

/** Drawer-local draft for one Bot instance; applied only on confirm. */
type BotDraft = {
  bot_id: string
  secret: string
  ws_url: string
  upload_timeout_seconds: number
}

function draftFromBot(bot: Json, secret: string): BotDraft {
  return {
    bot_id: String(bot.bot_id || ''),
    secret,
    ws_url: String(bot.ws_url || ''),
    upload_timeout_seconds: Number(bot.upload_timeout_seconds ?? 60),
  }
}

export function WeComSettingsPanel({
  value,
  change,
  secretInputs,
  setSecretInputs,
  secretStatus,
}: SettingsPanelProps) {
  const bots = useMemo(() => (value.bots || {}) as Record<string, Json>, [value.bots])
  const entries = useMemo(() => Object.entries(bots), [bots])
  const [instanceId, setInstanceId] = useState(() => generateWeComInstanceId(Object.keys(bots)))
  const normalizedId = instanceId.trim()
  const request = useConfirm()
  const notify = useToast()
  // The drawer holds an isolated draft; the page config only changes on apply.
  const [editorOpen, setEditorOpen] = useState(false)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [draft, setDraft] = useState<BotDraft | null>(null)
  const [idError, setIdError] = useState('')

  const updateBot = (id: string, patch: Json) => {
    change('bots', { ...bots, [id]: { ...bots[id], ...patch } })
  }
  const closeEditor = () => {
    setEditorOpen(false)
    setDraft(null)
    setEditingId(null)
    setIdError('')
  }
  const openCreate = () => {
    setEditingId(null)
    setInstanceId(generateWeComInstanceId(Object.keys(bots)))
    setDraft(draftFromBot({}, ''))
    setIdError('')
    setEditorOpen(true)
  }
  const openEdit = (id: string) => {
    setEditingId(id)
    setDraft(draftFromBot(bots[id] || {}, secretInputs[secretPath(id)] || ''))
    setIdError('')
    setEditorOpen(true)
  }
  const liveIdError = !editingId
    ? normalizedId && !WECOM_INSTANCE_ID_PATTERN.test(normalizedId)
      ? t('使用 1–32 位小写字母、数字、下划线或连字符，并以字母开头。')
      : normalizedId && bots[normalizedId]
        ? t('这个 instance_id 已经存在，请换一个。')
        : ''
    : ''
  const resolvedIdError = liveIdError || idError

  const applyBot = () => {
    if (!draft) return
    const targetId = editingId ?? normalizedId
    if (!editingId) {
      if (!WECOM_INSTANCE_ID_PATTERN.test(normalizedId)) {
        setIdError(t('使用 1–32 位小写字母、数字、下划线或连字符，并以字母开头。'))
        return
      }
      if (bots[normalizedId]) {
        setIdError(t('这个 instance_id 已经存在，请换一个。'))
        return
      }
    }
    change('bots', {
      ...bots,
      [targetId]: {
        ...(editingId ? bots[targetId] || {} : {}),
        enabled: bots[targetId]?.enabled !== false,
        bot_id: draft.bot_id.trim(),
        secret: editingId ? (bots[targetId]?.secret ?? '') : '',
        ws_url: draft.ws_url.trim(),
        upload_timeout_seconds: draft.upload_timeout_seconds,
      },
    })
    const nextSecrets = { ...secretInputs }
    if (draft.secret.trim()) nextSecrets[secretPath(targetId)] = draft.secret.trim()
    else delete nextSecrets[secretPath(targetId)]
    setSecretInputs(nextSecrets)
    notify({ message: t('已应用到草稿，点击底部保存生效') })
    closeEditor()
  }
  const removeBot = (id: string) => {
    void (async () => {
      const ok = await request({
        title: t(
          '移除企业微信 Bot 实例“{{id}}”？本地的联系人状态会保留，重新添加同名实例时可继续使用。',
          { id },
        ),
        tone: 'danger',
        confirmLabel: t('移除 Bot 实例'),
      })
      if (!ok) return
      change('bots', Object.fromEntries(Object.entries(bots).filter(([key]) => key !== id)))
      const nextSecrets = { ...secretInputs }
      delete nextSecrets[secretPath(id)]
      setSecretInputs(nextSecrets)
    })()
  }

  return (
    <div className="telegram-settings">
      <section className="telegram-overview">
        <div>
          <RadioTower size={20} />
          <span>
            <b>
              {entries.length
                ? t('{{count}} 个 Bot 实例', { count: entries.length })
                : t('尚未配置 Bot')}
            </b>
          </span>
        </div>
        <div className="row-actions">
          <Tag tone={'accent'}>{t('保存后立即重配')}</Tag>
          <Button variant="outline" size="sm" onClick={openCreate}>
            <Plus size={14} />
            {t('添加 Bot 实例')}
          </Button>
        </div>
      </section>

      {entries.length ? (
        <div className="telegram-bot-list">
          {entries.map(([id, bot]) => {
            const path = secretPath(id)
            const status = secretStatus[path]
            return (
              <article key={id}>
                <header>
                  <div className="telegram-bot-mark">
                    <Bot size={19} />
                  </div>
                  <span>
                    <b>{defaultWeComDisplayName(id)}</b>
                    <code>
                      wecom:{id}:single|group:{'{chat_id}'}
                    </code>
                  </span>
                  <Switch
                    checked={bot.enabled !== false}
                    onChange={(event) => updateBot(id, { enabled: event.target.checked })}
                  >
                    {t('启用')}
                  </Switch>
                  <Button size="sm" variant="ghost" onClick={() => openEdit(id)}>
                    {t('编辑')}
                  </Button>
                  <IconButton
                    size="sm"
                    variant="ghost"
                    className="danger-icon"
                    aria-label={t('移除 Bot 实例')}
                    title={t('移除 Bot 实例')}
                    onClick={() => removeBot(id)}
                  >
                    <Trash2 size={15} />
                  </IconButton>
                </header>
                <small className="telegram-bot-status">
                  {secretInputs[path]
                    ? t('待保存新密钥')
                    : status?.configured
                      ? t('当前已配置 · 尾号 {{last4}}', { last4: status.last4 || '' })
                      : t('当前未配置')}
                </small>
              </article>
            )
          })}
        </div>
      ) : (
        <EmptyState
          className="provider-empty"
          message={t('还没有企业微信 Bot。添加实例后填写 Bot ID 与 Secret。')}
        />
      )}

      <div className="telegram-note">
        <b>{t('长连接说明')}</b>
        <span>
          {t(
            '每个实例维护独立的 WebSocket 连接；被新连接挤下线（踢出）的实例不会自动重连，需重新触发配置。',
          )}
        </span>
      </div>

      {editorOpen && draft && (
        <Drawer
          size="md"
          eyebrow={t('企业微信 Bot')}
          title={editingId ? t('编辑 Bot 实例') : t('添加 Bot 实例')}
          description={
            editingId
              ? t('实例 ID 在创建后保持不变；修改的参数保存后立即重配。')
              : t('已生成可编辑的 4 位 instance_id；也可以自定义。')
          }
          closeLabel={t('关闭')}
          footer={
            <>
              <Button variant="ghost" onClick={closeEditor}>
                {t('取消')}
              </Button>
              <Button variant="primary" onClick={applyBot}>
                {t('应用到草稿')}
              </Button>
            </>
          }
          onDismiss={closeEditor}
        >
          <div className="telegram-bot-fields">
            {!editingId ? (
              <Field label={t('WeCom instance_id')} required error={resolvedIdError || undefined}>
                {(control) => (
                  <Input
                    {...control}
                    value={instanceId}
                    onChange={(event) => {
                      setInstanceId(event.target.value)
                      if (idError) setIdError('')
                    }}
                    aria-label={t('WeCom instance_id')}
                  />
                )}
              </Field>
            ) : (
              <Field label={t('WeCom instance_id')}>
                {(control) => <Input {...control} value={editingId} readOnly />}
              </Field>
            )}
            <Field label={t('Bot ID')}>
              {(control) => (
                <Input
                  {...control}
                  value={draft.bot_id}
                  onChange={(event) => setDraft({ ...draft, bot_id: event.target.value })}
                  placeholder={t('企业微信应用 Bot ID')}
                />
              )}
            </Field>
            <Field
              label={t('企业微信 Secret')}
              hint={
                editingId && secretStatus[secretPath(editingId)]?.configured
                  ? t('当前已配置 · 尾号 {{last4}}', {
                      last4: secretStatus[secretPath(editingId)]?.last4 || '',
                    })
                  : t('当前未配置')
              }
            >
              {(control) => (
                <SecretInput
                  {...control}
                  value={draft.secret}
                  onChange={(event) => setDraft({ ...draft, secret: event.target.value })}
                  showLabel={t('显示企业微信 Secret')}
                  hideLabel={t('隐藏企业微信 Secret')}
                  clearLabel={t('清除企业微信 Secret')}
                  onClear={() => setDraft({ ...draft, secret: '' })}
                  placeholder={
                    editingId && secretStatus[secretPath(editingId)]?.configured
                      ? t('••••••••{{last4}}（留空保留）', {
                          last4: secretStatus[secretPath(editingId)]?.last4 || '',
                        })
                      : t('企业微信 Secret')
                  }
                />
              )}
            </Field>
            <Field label={t('WebSocket 地址')}>
              {(control) => (
                <Input
                  {...control}
                  value={draft.ws_url}
                  onChange={(event) => setDraft({ ...draft, ws_url: event.target.value })}
                  placeholder={t('可选；留空使用默认地址')}
                />
              )}
            </Field>
            <Field label={t('上传超时（秒）')} hint={t('等待媒体上传完成的上限，范围 1–3600。')}>
              {(control) => (
                <Input
                  {...control}
                  type="number"
                  min="1"
                  max="3600"
                  step="1"
                  value={draft.upload_timeout_seconds}
                  onChange={(event) =>
                    setDraft({ ...draft, upload_timeout_seconds: Number(event.target.value) })
                  }
                />
              )}
            </Field>
          </div>
        </Drawer>
      )}
    </div>
  )
}
