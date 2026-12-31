import { dc } from '../demoStyles'
import { useState, type FormEvent } from 'react'
import { Button, Select } from '@coworker/ui/primitives'
import { useText } from '../text'
import { Demo, Row } from '../ui'

export function SelectsSection() {
  const text = useText()
  const [voice, setVoice] = useState('frost')
  const [channel, setChannel] = useState('')

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const chosen = String(new FormData(event.currentTarget).get('channel') ?? '')
    setChannel(chosen)
  }

  return (
    <>
      <Demo
        title={['受控与分组', 'Controlled and grouped']}
        caption={[
          '选项以数据传入；分组条目渲染为带标题的组，disabled 项可见但不可选。',
          'Choices are passed as data; group entries render with headings and disabled entries stay visible but unselectable.',
        ]}
      >
        <Row>
          <Select
            aria-label={text('音色')}
            value={voice}
            onChange={setVoice}
            options={[
              { value: 'frost', label: text('青霜', 'Frost') },
              { value: 'amber', label: text('琥珀', 'Amber') },
              { value: 'echo', label: text('回声', 'Echo'), disabled: true },
            ]}
          />
          <Select
            aria-label={text('带分组的选择')}
            defaultValue="relay"
            options={[
              {
                label: text('内置通道', 'Built-in channels'),
                options: [
                  { value: 'relay', label: text('自托管中继', 'Self-hosted relay') },
                  { value: 'tunnel', label: text('公网隧道', 'Public tunnel') },
                ],
              },
              {
                label: text('自定义通道', 'Custom channels'),
                options: [
                  { value: 'webhook', label: text('Webhook 转发', 'Webhook forwarding') },
                  {
                    value: 'unavailable',
                    label: text('已弃用的通道', 'Retired channel'),
                    disabled: true,
                  },
                ],
              },
            ]}
          />
        </Row>
      </Demo>
      <Demo
        title={['长列表搜索', 'Searchable long list']}
        caption={[
          'search 属性在弹出层内加入搜索框（Esc 先清查询再关闭）；关闭状态下触发器仍支持按字母跳转。',
          'The search prop adds a search field inside the popup (Escape clears the query first, then closes); the closed trigger still supports type-ahead.',
        ]}
      >
        <Select
          aria-label={text('搜索音色')}
          defaultValue="frost"
          search={{
            label: text('搜索音色…', 'Search voices…'),
            emptyMessage: text('没有匹配的音色', 'No matching voices'),
          }}
          options={[
            { value: 'frost', label: text('青霜', 'Frost') },
            { value: 'amber', label: text('琥珀', 'Amber') },
            { value: 'echo', label: text('回声', 'Echo') },
            { value: 'linen', label: text('亚麻', 'Linen') },
            { value: 'cobalt', label: text('钴蓝', 'Cobalt') },
            { value: 'juniper', label: text('杜松', 'Juniper') },
            { value: 'marble', label: text('云石', 'Marble') },
            { value: 'sable', label: text('黑貂', 'Sable') },
          ]}
        />
      </Demo>
      <Demo
        title={['必填校验', 'Required validation']}
        caption={[
          'name 参与原生表单提交；required 的空值会阻止提交并在触发器旁显示校验消息。',
          'name joins native form submission; an empty required value blocks submit and shows a message beside the trigger.',
        ]}
      >
        <Row>
          <form onSubmit={submit}>
            <Row>
              <Select
                name="channel"
                required
                aria-label={text('回复通道')}
                defaultValue=""
                options={[
                  { value: '', label: text('请选择通道…', 'Pick a channel…') },
                  { value: 'chat', label: text('聊天', 'Chat') },
                  { value: 'mail', label: text('邮件', 'Mail') },
                ]}
              />
              <Button type="submit" variant="primary" size="sm">
                {text('提交', 'Submit')}
              </Button>
            </Row>
          </form>
        </Row>
        {channel && (
          <p className={dc('demo-caption')}>
            {text('已提交通道：', 'Submitted channel: ')}
            <code>{channel}</code>
          </p>
        )}
      </Demo>
    </>
  )
}
