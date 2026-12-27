import { useRef, useState } from 'react'
import { Save } from 'lucide-react'
import {
  ConfirmDialog,
  CopyableField,
  DangerZone,
  PageHeader,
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
      <div className="demo-settings-page">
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
          <p className="demo-caption">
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
    </Demo>
  )
}
