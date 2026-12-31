import { dc } from '../demoStyles'
import { useRef, useState } from 'react'
import { Save } from 'lucide-react'
import {
  ConfirmDialog,
  CopyableField,
  DangerZone,
  PageHeader,
  SchemaForm,
  ChannelStatusCard,
  SettingsCard,
  SettingsOverrideStrip,
  SettingsPage,
  SettingsRow,
  SettingsSection,
  StickyActionBar,
} from '@coworker/ui/patterns'
import { Button, Input, Select, Switch, useToast } from '@coworker/ui/primitives'
import { SectionCard } from '@coworker/ui/patterns'
import { useText } from '../text'
import { Demo } from '../ui'

export function SettingsSectionDemo() {
  const text = useText()
  const notify = useToast()
  const [autoReply, setAutoReply] = useState(true)
  const [pendingRemove, setPendingRemove] = useState(false)
  const [pendingOverrides, setPendingOverrides] = useState<string[]>([])
  const [schemaValues, setSchemaValues] = useState<Record<string, unknown>>({
    enabled: true,
    timeout_seconds: 30,
    mode: 'auto',
    allow_list: ['example:*'],
  })
  const [schemaSecret, setSchemaSecret] = useState<Record<string, string>>({})
  const nameField = useRef<HTMLInputElement>(null)

  function save() {
    notify({ message: text('设置已保存', 'Settings saved') })
  }

  function copyValue(value: string) {
    try {
      void navigator.clipboard?.writeText(value)
    } catch {
      // Clipboard access can be denied; the toast below still confirms the action.
    }
    notify({ message: text('已复制到剪贴板', 'Copied to clipboard') })
  }

  return (
    <Demo
      title={['设置页组合', 'Settings page composition']}
      caption={[
        'PageHeader、SettingsSection、SettingsRow、CopyableField、DangerZone 与 StickyActionBar 组成完整页面；复制与危险操作的结果通过 Toast 反馈。',
        'PageHeader, SettingsSection, SettingsRow, CopyableField, DangerZone and StickyActionBar compose a full page; copy and destructive outcomes surface as toasts.',
      ]}
      flow="col"
    >
      <div className={dc('demo-settings-page')}>
        <PageHeader
          title={text('通联设置', 'Channel settings')}
          titleId="demo-settings-title"
          description={text(
            '控制搭档如何与外界保持联系。',
            'Control how the counterpart stays in touch.',
          )}
          actions={
            <Button size="sm" variant="ghost" onClick={() => nameField.current?.focus()}>
              {text('定位名称字段', 'Focus the name field')}
            </Button>
          }
        />
        <SettingsSection aria-labelledby="demo-settings-title">
          <SettingsRow
            label={text('显示名称', 'Display name')}
            hint={text('出现在状态页与消息中', 'Shown on the status page and in messages')}
            htmlFor="demo-settings-name"
          >
            <Input id="demo-settings-name" ref={nameField} defaultValue="Demo" />
          </SettingsRow>
          <SettingsRow label={text('默认回复通道', 'Default reply channel')}>
            <Select
              name="demo-settings-channel"
              aria-label={text('默认回复通道')}
              defaultValue="chat"
              options={[
                { value: 'chat', label: text('聊天', 'Chat') },
                { value: 'mail', label: text('邮件', 'Mail') },
              ]}
            />
          </SettingsRow>
          <SettingsRow
            label={text('自动回复', 'Auto reply')}
            hint={text('离开时自动告知对方', 'Tell counterparts automatically while away')}
          >
            <Switch checked={autoReply} onChange={(event) => setAutoReply(event.target.checked)}>
              {autoReply ? text('已开启', 'On') : text('已关闭', 'Off')}
            </Switch>
          </SettingsRow>
          <CopyableField
            label={text('访问令牌', 'Access token')}
            value="cw_demo_4f2a-9c81"
            copyLabel={text('复制', 'Copy')}
            onCopy={copyValue}
          />
        </SettingsSection>
        <DangerZone
          title={text('危险区域', 'Danger zone')}
          description={text(
            '这些操作立即生效且不易恢复。',
            'These actions apply immediately and are hard to undo.',
          )}
        >
          <Button variant="danger" size="sm" onClick={() => setPendingRemove(true)}>
            {text('重置身份…', 'Reset identity…')}
          </Button>
        </DangerZone>
        <StickyActionBar
          sticky={false}
          status={text('有 1 项未保存的修改', '1 unsaved change')}
          save={{
            onClick: save,
            children: (
              <>
                <Save size={15} aria-hidden="true" />
                {text('保存', 'Save')}
              </>
            ),
          }}
          cancel={{
            onClick: () => notify({ message: text('已放弃修改', 'Changes discarded') }),
            children: text('放弃修改', 'Discard'),
          }}
        />
      </div>
      {pendingRemove && (
        <ConfirmDialog
          title={text('重置身份？', 'Reset identity?')}
          confirmLabel={text('确认重置', 'Reset')}
          cancelLabel={text('取消', 'Cancel')}
          onDismiss={() => setPendingRemove(false)}
          onConfirm={() => {
            setPendingRemove(false)
            notify({ message: text('身份已重置（演示）', 'Identity reset (demo)') })
          }}
        >
          <p className={dc('demo-caption')}>
            {text(
              '密钥、记忆与房间绑定都会解除。',
              'Keys, memories and room bindings are all released.',
            )}
          </p>
        </ConfirmDialog>
      )}
      <Demo
        title={['SectionCard', 'SectionCard']}
        caption={[
          '设置卡片统一结构：标题 + 徽标 + 操作槽 + 正文 + 可选页脚。',
          'The unified settings card: heading with badge and action slot, body and optional footer.',
        ]}
        flow="col"
      >
        <SectionCard
          title={text('默认模型', 'Default model')}
          description={text('调用未指定模型时使用。', 'Used when a call names no model.')}
          badge={{ label: text('热更新生效', 'Hot reload'), tone: 'success' }}
          action={<Button size="sm">{text('检查连接', 'Test connection')}</Button>}
          footer={<span>{text('更改在下一次调用生效。', 'Changes apply on the next call.')}</span>}
        >
          <Input defaultValue={text('示例模型', 'example-model')} />
        </SectionCard>
      </Demo>
      <Demo
        title={['ChannelStatusCard', 'ChannelStatusCard']}
        caption={[
          '消息信道工作台的真实运行状态卡：显示名 + 健康态 + 摘要与指标。',
          'The channel workbench live-status card: display name, health pill, summary and metrics.',
        ]}
        flow="col"
      >
        <ChannelStatusCard
          title={text('Telegram', 'Telegram')}
          health="healthy"
          healthLabel={text('运行正常', 'Healthy')}
          detail={text('实例 2 个 · 队列 0', '2 instances · queue 0')}
        />
        <ChannelStatusCard
          title={text('微信 Claw', 'Weixin Claw')}
          health="degraded"
          healthLabel={text('降级运行', 'Degraded')}
          summary={text('第 1 次重连中', 'Reconnecting (attempt 1)')}
        />
      </Demo>
      <Demo
        title={['声明式设置页与 SchemaForm', 'Declarative settings shell and SchemaForm']}
        caption={[
          'SettingsPage、SettingsCard、SettingsOverrideStrip 与 SchemaForm 为 Tier 1 插件提供统一的声明式配置渲染能力。',
          'SettingsPage, SettingsCard, SettingsOverrideStrip and SchemaForm power Tier 1 declarative plugin configuration.',
        ]}
        flow="col"
      >
        <SettingsPage>
          <SettingsOverrideStrip
            items={[
              {
                path: 'demo.timeout_seconds',
                label: text('请求超时', 'Request timeout'),
                pending: pendingOverrides.includes('demo.timeout_seconds'),
              },
            ]}
            title={text('管理端覆盖（1 项）', 'Admin overrides (1 field)')}
            restoreAllLabel={text('全部恢复继承', 'Restore all')}
            undoAllLabel={text('撤销全部恢复', 'Undo all')}
            restoreItemLabel={(label) => text(`恢复继承：${label}`, `Restore: ${label}`)}
            pendingItemLabel={(label) => text(`保存后恢复：${label}`, `Pending restore: ${label}`)}
            onToggle={(path) =>
              setPendingOverrides((current) =>
                current.includes(path)
                  ? current.filter((item) => item !== path)
                  : [...current, path],
              )
            }
            onToggleAll={() =>
              setPendingOverrides((current) => (current.length > 0 ? [] : ['demo.timeout_seconds']))
            }
          />
          <SettingsCard
            title={text('外壳卡片', 'SettingsCard')}
            description={text(
              '用于分组承载声明式或自定义表单。',
              'Groups declarative or custom forms.',
            )}
            badge={{ label: text('热更新生效', 'Hot reload'), tone: 'success' }}
          >
            <Input defaultValue={text('示例参数', 'example-value')} aria-label="demo-setting" />
          </SettingsCard>
          <SchemaForm
            cards={[
              {
                id: 'demo-schema',
                titleKey: text('插件参数', 'Plugin parameters'),
                descriptionKey: text(
                  '由 Schema 声明自动生成字段、提示与条件显隐。',
                  'Fields, hints and visibility rules generated from a declarative schema.',
                ),
                fields: [
                  {
                    key: 'enabled',
                    type: 'boolean',
                    labelKey: text('启用插件', 'Enable plugin'),
                    hotReload: true,
                  },
                  {
                    key: 'mode',
                    type: 'select',
                    labelKey: text('运行模式', 'Mode'),
                    options: [
                      { value: 'auto', labelKey: text('自动', 'Auto') },
                      { value: 'manual', labelKey: text('手动', 'Manual') },
                    ],
                  },
                  {
                    key: 'timeout_seconds',
                    type: 'integer',
                    labelKey: text('超时秒数', 'Timeout (seconds)'),
                    min: 1,
                    max: 300,
                    hotReload: true,
                  },
                  {
                    key: 'api_key',
                    type: 'secret',
                    labelKey: text('访问密钥', 'API key'),
                  },
                  {
                    key: 'allow_list',
                    type: 'string_list',
                    labelKey: text('允许列表', 'Allow list'),
                  },
                ],
              },
            ]}
            values={schemaValues}
            onChange={(key, value) => setSchemaValues((current) => ({ ...current, [key]: value }))}
            secretInputs={schemaSecret}
            onSecretChange={(key, value) =>
              setSchemaSecret((current) => ({ ...current, [key]: value }))
            }
            secretStatus={{ api_key: { configured: true, last4: '9c81' } }}
            labels={{
              hotReload: text('热更新生效', 'Hot reload'),
              restartRequired: text('需重启', 'Restart required'),
              partialHotReload: text('部分热更新', 'Partial hot reload'),
              showSecret: text('显示密钥', 'Show secret'),
              hideSecret: text('隐藏密钥', 'Hide secret'),
              clearSecret: text('清除密钥', 'Clear secret'),
              secretConfigured: (last4) =>
                text(`当前已配置 · 尾号 ${last4}`, `Configured · ends with ${last4}`),
              secretUnset: text('当前未配置', 'Not configured'),
              secretKeepPlaceholder: (last4) =>
                text(`••••••••${last4}（留空保留）`, `••••••••${last4} (keep)`),
              addListItem: text('添加规则', 'Add item'),
              removeListItem: (value) => text(`删除 ${value}`, `Remove ${value}`),
              emptyList: text('暂无条目', 'Empty'),
              invalidJson: text('JSON 格式无效', 'Invalid JSON'),
              enabled: text('已开启', 'On'),
              disabled: text('已关闭', 'Off'),
            }}
          />
        </SettingsPage>
      </Demo>
    </Demo>
  )
}
