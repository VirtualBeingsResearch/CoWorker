import { dc } from '../demoStyles'
import { useState } from 'react'
import {
  Chip,
  Checkbox,
  Input,
  Radio,
  SecretInput,
  Switch,
  Textarea,
} from '@coworker/ui/primitives'
import { Field } from '@coworker/ui/primitives'
import { TagInput } from '@coworker/ui/patterns'
import { useText } from '../text'
import { Demo, Row } from '../ui'

export function FieldsSection() {
  const text = useText()
  const [enabled, setEnabled] = useState(true)
  const [remember, setRemember] = useState(false)
  const [token, setToken] = useState('cw_demo_4f2a')
  const [name, setName] = useState('')
  const [rules, setRules] = useState<string[]>(['read:inbox', 'write:notes'])
  return (
    <>
      <Demo
        title={['Input 与 Textarea', 'Input and Textarea']}
        caption={[
          '保留原生表单行为，label 通过 htmlFor/id 关联。',
          'Native form behaviour is kept; associate labels via htmlFor/id.',
        ]}
      >
        <Row>
          <label className={dc('demo-field')} htmlFor="demo-name">
            <span>{text('名称', 'Name')}</span>
            <Input id="demo-name" placeholder={text('精灵名称', 'Sprite name')} />
          </label>
          <label className={dc('demo-field')} htmlFor="demo-token">
            <span>{text('只读值', 'Read-only value')}</span>
            <Input id="demo-token" readOnly value="cw_demo_4f2a" />
          </label>
          <label className={dc('demo-field')} htmlFor="demo-notes">
            <span>{text('备注', 'Notes')}</span>
            <Textarea id="demo-notes" rows={3} placeholder={text('多行文本', 'Multi-line text')} />
          </label>
        </Row>
      </Demo>
      <Demo
        title={['Field 校验态', 'Field validation']}
        caption={[
          'required 渲染视觉星号并透传控件；error 以 role="alert" 内联渲染并自动接入 aria-describedby 与 aria-invalid。',
          'required draws the marker and forwards to the control; error renders inline with role="alert" and wires aria-describedby and aria-invalid.',
        ]}
        flow="col"
      >
        <Field
          label={text('连接名称', 'Connection name')}
          required
          error={name ? undefined : text('连接名称不能为空', 'The connection name is required')}
          hint={text('显示在连接列表中', 'Shown in the connection list')}
        >
          {(props) => (
            <Input
              {...props}
              value={name}
              onChange={(event) => setName(event.currentTarget.value)}
              placeholder={text('例如 生产环境', 'e.g. Production')}
            />
          )}
        </Field>
        <Field label={text('备注', 'Notes')} hint={text('选填', 'Optional')}>
          {(props) => <Textarea {...props} rows={2} />}
        </Field>
      </Demo>
      <Demo
        title={['SecretInput', 'SecretInput']}
        caption={[
          '密钥输入框内置显隐切换与一键清空；受控与非受控用法都支持。',
          'Secret entry with a built-in reveal toggle and clear action; controlled and uncontrolled both work.',
        ]}
      >
        <Field label={text('访问令牌', 'Access token')}>
          {(props) => (
            <SecretInput
              {...props}
              value={token}
              onChange={(event) => setToken(event.currentTarget.value)}
              autoComplete="off"
              showLabel={text('显示令牌', 'Show token')}
              hideLabel={text('隐藏令牌', 'Hide token')}
              clearLabel={text('清空令牌', 'Clear token')}
              onClear={() => setToken('')}
            />
          )}
        </Field>
      </Demo>
      <Demo
        title={['Chip 与 TagInput', 'Chip and TagInput']}
        caption={[
          'Chip 是带移除/动作的紧凑数据项；TagInput 用回车添加（IME 保护）并自动去重。',
          'Chip is a compact removable data item; TagInput adds on Enter (IME guarded) and dedupes.',
        ]}
        flow="col"
      >
        <Row>
          <Chip tone="accent">{text('已选对象', 'Selected object')}</Chip>
          <Chip
            tone="neutral"
            onRemove={() => undefined}
            removeLabel={text('移除规则', 'Remove rule')}
          >
            rule:cleanup
          </Chip>
          <Chip tone="danger" onClick={() => undefined}>
            {text('点按芯片', 'Pressable chip')}
          </Chip>
        </Row>
        <TagInput
          values={rules}
          onChange={setRules}
          addLabel={text('添加规则', 'Add rule')}
          removeLabel={(value) => text(`移除 ${value}`, `Remove ${value}`)}
          emptyLabel={text('还没有规则。', 'No rules yet.')}
          placeholder={text('例如 read:inbox', 'e.g. read:inbox')}
        />
      </Demo>
      <Demo
        title={['Checkbox 与 Switch', 'Checkbox and Switch']}
        caption={[
          '两者都是原生复选框：Checkbox 是多选值，Switch 表达即时开关。',
          'Both are native checkboxes: Checkbox collects values, Switch expresses an immediate toggle.',
        ]}
      >
        <Row>
          <label className={dc('demo-check')}>
            <Checkbox checked={remember} onChange={(event) => setRemember(event.target.checked)} />
            {text('记住这台设备', 'Remember this device')}
          </label>
          <label className={dc('demo-check')}>
            <Radio name="demo-radio" readOnly checked={false} />
            {text('单选', 'Choice')}
          </label>
          <Switch checked={enabled} onChange={(event) => setEnabled(event.target.checked)}>
            {enabled ? text('已启用', 'Enabled') : text('已停用', 'Disabled')}
          </Switch>
        </Row>
      </Demo>
    </>
  )
}
