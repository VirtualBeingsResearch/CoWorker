import { dc } from '../demoStyles'
import { useState } from 'react'
import { EditableCombobox } from '@coworker/ui/primitives'
import { useText } from '../text'
import { Demo, Row } from '../ui'

const MODELS = [
  'demo-model-large',
  'demo-model-large-latest',
  'demo-model-small',
  'demo-model-reasoning',
  'legacy-model-v1',
]

export function ComboboxSection() {
  const text = useText()
  const [model, setModel] = useState('demo-model-large')
  return (
    <Demo
      title={['自由文本模型 ID', 'Free-text model ID']}
      caption={[
        '受控输入，允许任何文本并在输入时过滤推荐项；value 展示当前提交值。',
        'A controlled input accepting any text while filtering suggestions; the value below shows the committed text.',
      ]}
    >
      <Row>
        <EditableCombobox
          id="demo-model-input"
          aria-label={text('模型 ID')}
          value={model}
          onChange={setModel}
          options={MODELS.map((id) => ({ value: id }))}
          normalize={(value) => value.trim()}
          placeholder={text('选择推荐模型或输入任意 ID', 'Pick a suggested model or type any ID')}
          emptyMessage={text(
            '没有匹配的推荐模型；仍可直接使用当前输入。',
            'No matching suggestions; the current text still applies.',
          )}
          toggleLabel={text('展开推荐模型', 'Show suggested models')}
        />
      </Row>
      <p className={dc('demo-caption')}>
        {text('当前值：', 'Current value: ')}
        <code>{model}</code>
      </p>
    </Demo>
  )
}
