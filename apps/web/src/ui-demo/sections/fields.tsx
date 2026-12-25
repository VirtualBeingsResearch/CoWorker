import { useState } from 'react'
import { Checkbox, Input, Radio, Switch, Textarea } from '@coworker/ui/primitives'
import { useText } from '../text'
import { Demo, Row } from '../ui'

export function FieldsSection() {
  const text = useText()
  const [enabled, setEnabled] = useState(true)
  const [remember, setRemember] = useState(false)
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
          <label className="demo-field" htmlFor="demo-name">
            <span>{text('名称', 'Name')}</span>
            <Input id="demo-name" placeholder={text('精灵名称', 'Sprite name')} />
          </label>
          <label className="demo-field" htmlFor="demo-token">
            <span>{text('只读值', 'Read-only value')}</span>
            <Input id="demo-token" readOnly value="cw_demo_4f2a" />
          </label>
          <label className="demo-field" htmlFor="demo-notes">
            <span>{text('备注', 'Notes')}</span>
            <Textarea id="demo-notes" rows={3} placeholder={text('多行文本', 'Multi-line text')} />
          </label>
        </Row>
      </Demo>
      <Demo
        title={['Checkbox 与 Switch', 'Checkbox and Switch']}
        caption={[
          '两者都是原生复选框：Checkbox 是多选值，Switch 表达即时开关。',
          'Both are native checkboxes: Checkbox collects values, Switch expresses an immediate toggle.',
        ]}
      >
        <Row>
          <label className="demo-check">
            <Checkbox checked={remember} onChange={(event) => setRemember(event.target.checked)} />
            {text('记住这台设备', 'Remember this device')}
          </label>
          <label className="demo-check">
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
