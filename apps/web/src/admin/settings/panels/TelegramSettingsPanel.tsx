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
  defaultTelegramDisplayName,
  generateTelegramInstanceId,
  TELEGRAM_INSTANCE_ID_PATTERN,
} from '../telegramInstanceId'
import type { Json, SettingsPanelProps } from '../types'

function tokenPath(instanceId: string) {
  return `telegram.bots.${instanceId}.bot_token`
}

/** Drawer-local draft for one Bot instance; applied only on confirm. */
type BotDraft = {
  display_name: string
  token: string
  api_base_url: string
  local_mode: boolean
  max_download_mb: number
  max_upload_mb: number
  upload_timeout_seconds: number
  poll_timeout_seconds: number
}

function draftFromBot(bot: Json, token: string): BotDraft {
  return {
    display_name: String(bot.display_name || ''),
    token,
    api_base_url: String(bot.api_base_url || 'https://api.telegram.org'),
    local_mode: Boolean(bot.local_mode),
    max_download_mb: Number(bot.max_download_mb ?? 20),
    max_upload_mb: Number(bot.max_upload_mb ?? 50),
    upload_timeout_seconds: Number(bot.upload_timeout_seconds ?? 60),
    poll_timeout_seconds: Number(bot.poll_timeout_seconds ?? 30),
  }
}

export function TelegramSettingsPanel({
  value,
  change,
  secretInputs,
  setSecretInputs,
  secretStatus,
}: SettingsPanelProps) {
  const bots = useMemo(() => (value.bots || {}) as Record<string, Json>, [value.bots])
  const entries = useMemo(() => Object.entries(bots), [bots])
  const [instanceId, setInstanceId] = useState(() => generateTelegramInstanceId(Object.keys(bots)))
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
    const generated = generateTelegramInstanceId(Object.keys(bots))
    setEditingId(null)
    setInstanceId(generated)
    setDraft({ ...draftFromBot({}, ''), display_name: defaultTelegramDisplayName(generated) })
    setIdError('')
    setEditorOpen(true)
  }
  const openEdit = (id: string) => {
    setEditingId(id)
    setDraft(draftFromBot(bots[id] || {}, secretInputs[tokenPath(id)] || ''))
    setIdError('')
    setEditorOpen(true)
  }
  const liveIdError = !editingId
    ? normalizedId && !TELEGRAM_INSTANCE_ID_PATTERN.test(normalizedId)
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
      if (!TELEGRAM_INSTANCE_ID_PATTERN.test(normalizedId)) {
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
        display_name: draft.display_name.trim() || defaultTelegramDisplayName(targetId),
        bot_token: editingId ? (bots[targetId]?.bot_token ?? '') : '',
        api_base_url: draft.api_base_url,
        local_mode: draft.local_mode,
        max_download_mb: draft.max_download_mb,
        max_upload_mb: draft.max_upload_mb,
        upload_timeout_seconds: draft.upload_timeout_seconds,
        poll_timeout_seconds: draft.poll_timeout_seconds,
      },
    })
    const nextSecrets = { ...secretInputs }
    if (draft.token.trim()) nextSecrets[tokenPath(targetId)] = draft.token.trim()
    else delete nextSecrets[tokenPath(targetId)]
    setSecretInputs(nextSecrets)
    notify({ message: t('已应用到草稿，点击底部保存生效') })
    closeEditor()
  }
  const removeBot = (id: string) => {
    void (async () => {
      const ok = await request({
        title: t(
          '移除 Telegram Bot 实例“{{id}}”？本地 offset 与联系人状态会保留，重新添加同名实例时可继续使用。',
          { id },
        ),
        tone: 'danger',
        confirmLabel: t('移除 Bot 实例'),
      })
      if (!ok) return
      change('bots', Object.fromEntries(Object.entries(bots).filter(([key]) => key !== id)))
      const nextSecrets = { ...secretInputs }
      delete nextSecrets[tokenPath(id)]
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
            const secretPath = tokenPath(id)
            const status = secretStatus[secretPath]
            return (
              <article key={id}>
                <header>
                  <div className="telegram-bot-mark">
                    <Bot size={19} />
                  </div>
                  <span>
                    <b>{bot.display_name || id}</b>
                    <code>
                      tg:{id}:{'{chat_id}'}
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
                  {secretInputs[secretPath]
                    ? t('待保存新密钥')
                    : status?.configured
                      ? t('当前已配置 · 尾号 {{last4}}', { last4: status.last4 || '' })
                      : t('当前未配置')}
                  {bot.local_mode ? ` · ${t('自托管机器人 API 服务器')}` : ''}
                </small>
              </article>
            )
          })}
        </div>
      ) : (
        <EmptyState
          className="provider-empty"
          message={t('还没有 Telegram Bot。添加实例后填写 BotFather 提供的 Token。')}
        />
      )}

      <div className="telegram-note">
        <b>{t('群聊接收范围')}</b>
        <span>
          {t(
            'Bot 默认可能只收到命令、回复和提及；如需读取群内普通消息，请在 BotFather 中关闭该 Bot 的 Privacy Mode。已配置 webhook 的 Bot 不能同时使用长轮询。',
          )}
        </span>
      </div>

      {editorOpen && draft && (
        <Drawer
          size="md"
          eyebrow={t('Telegram Bot')}
          title={editingId ? t('编辑 Bot 实例') : t('添加 Bot 实例')}
          description={
            editingId
              ? t('实例 ID 在创建后保持不变；修改的参数保存后立即重配。')
              : t('已生成可编辑的 4 位 instance_id 和默认名称；也可以自定义。')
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
              <Field
                label={t('Telegram instance_id')}
                required
                error={resolvedIdError || undefined}
              >
                {(control) => (
                  <Input
                    {...control}
                    value={instanceId}
                    onChange={(event) => {
                      setInstanceId(event.target.value)
                      if (idError) setIdError('')
                    }}
                    aria-label={t('Telegram instance_id')}
                  />
                )}
              </Field>
            ) : (
              <Field label={t('Telegram instance_id')}>
                {(control) => <Input {...control} value={editingId} readOnly />}
              </Field>
            )}
            <Field label={t('显示名称')}>
              {(control) => (
                <Input
                  {...control}
                  value={draft.display_name}
                  maxLength={80}
                  onChange={(event) => setDraft({ ...draft, display_name: event.target.value })}
                  placeholder={t('例如 工作群机器人')}
                />
              )}
            </Field>
            <Field
              label={t('Bot Token')}
              hint={
                editingId && secretStatus[tokenPath(editingId)]?.configured
                  ? t('当前已配置 · 尾号 {{last4}}', {
                      last4: secretStatus[tokenPath(editingId)]?.last4 || '',
                    })
                  : t('当前未配置')
              }
            >
              {(control) => (
                <SecretInput
                  {...control}
                  value={draft.token}
                  onChange={(event) => setDraft({ ...draft, token: event.target.value })}
                  showLabel={t('显示 Bot Token')}
                  hideLabel={t('隐藏 Bot Token')}
                  clearLabel={t('清除 Bot Token')}
                  onClear={() => setDraft({ ...draft, token: '' })}
                  placeholder={
                    editingId && secretStatus[tokenPath(editingId)]?.configured
                      ? t('••••••••{{last4}}（留空保留）', {
                          last4: secretStatus[tokenPath(editingId)]?.last4 || '',
                        })
                      : t('从 BotFather 获取 Token')
                  }
                />
              )}
            </Field>
            <Field label={t('机器人 API 地址')}>
              {(control) => (
                <Input
                  {...control}
                  value={draft.api_base_url}
                  onChange={(event) => setDraft({ ...draft, api_base_url: event.target.value })}
                />
              )}
            </Field>
            <Field label={t('长轮询超时（秒）')}>
              {(control) => (
                <Input
                  {...control}
                  type="number"
                  min="1"
                  max="50"
                  step="1"
                  value={draft.poll_timeout_seconds}
                  onChange={(event) =>
                    setDraft({ ...draft, poll_timeout_seconds: Number(event.target.value) })
                  }
                />
              )}
            </Field>
            <label className="switch config-switch telegram-local-mode">
              <input
                type="checkbox"
                checked={draft.local_mode}
                onChange={(event) => setDraft({ ...draft, local_mode: event.target.checked })}
              />
              <i />
              <span>
                <b>{t('自托管机器人 API 服务器')}</b>
                <small>
                  {t(
                    '仅当服务以 --local 启动并与 Coworker 共享文件路径时开启；官方 API 或普通代理保持关闭。',
                  )}
                </small>
              </span>
            </label>
            <Field
              label={t('下载上限（MB）')}
              hint={t('官方 API 为 20；自托管服务器可调高，最高 2000。')}
            >
              {(control) => (
                <Input
                  {...control}
                  type="number"
                  min="1"
                  max="2000"
                  step="1"
                  value={draft.max_download_mb}
                  onChange={(event) =>
                    setDraft({ ...draft, max_download_mb: Number(event.target.value) })
                  }
                />
              )}
            </Field>
            <Field
              label={t('上传上限（MB）')}
              hint={t('官方 API 为 50；自托管服务器可调高，最高 2000。')}
            >
              {(control) => (
                <Input
                  {...control}
                  type="number"
                  min="1"
                  max="2000"
                  step="1"
                  value={draft.max_upload_mb}
                  onChange={(event) =>
                    setDraft({ ...draft, max_upload_mb: Number(event.target.value) })
                  }
                />
              )}
            </Field>
            <Field
              label={t('上传超时（秒）')}
              hint={t('单次 sendPhoto 或 sendDocument 的读写等待上限，范围 1–3600。')}
            >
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
