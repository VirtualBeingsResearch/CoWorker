import { dc } from '../demoStyles'
import { useState } from 'react'
import { CodeSurface, DisclosureRow, JsonTree } from '@coworker/ui/primitives'
import { CodeEditorField } from '@coworker/ui/patterns'
import { useText } from '../text'
import { Demo } from '../ui'

const SAMPLE_JSON = {
  name: 'demo-sprite',
  memory: { backend: 'file', entries: 128 },
  channels: ['web', 'dsh'],
  retired: null,
}

export function CodeSection() {
  const text = useText()
  const [template, setTemplate] = useState(
    '# 回复前检查\n- 语气保持简短\n- 引用来源: {{source}}\n\n{{content}}',
  )
  return (
    <>
      <Demo
        title={['CodeSurface 与 JsonTree', 'CodeSurface and JsonTree']}
        caption={[
          '两者都提供可选中文本和具名滚动区；JsonTree 的分支按需展开。',
          'Both offer selectable text in a named scroll region; JsonTree branches expand on demand.',
        ]}
      >
        <div className={dc('demo-code-stack')}>
          <CodeSurface
            label={text('模板示例')}
            text={'greeting = "你好，{{name}}"\nfarewell = "回头见"\n'}
          />
          <JsonTree value={SAMPLE_JSON} label={text('JSON 树示例')} />
        </div>
      </Demo>
      <Demo
        title={['DisclosureRow', 'DisclosureRow']}
        caption={[
          '原生 details/summary 交互与事件全部保留。',
          'Native details/summary activation and toggle events are preserved.',
        ]}
      >
        <DisclosureRow summary={text('高级选项', 'Advanced options')}>
          <p className={dc('demo-caption')}>
            {text('折叠内容在这里。', 'Collapsed content lives here.')}
          </p>
        </DisclosureRow>
      </Demo>
      <Demo
        title={['CodeEditorField', 'CodeEditorField']}
        caption={[
          '行号槽随滚动同步；摘要行数由 renderSummary 提供。',
          'The line-number gutter follows scrolling; renderSummary supplies the counts.',
        ]}
      >
        <CodeEditorField
          value={template}
          onChange={(event) => setTemplate(event.target.value)}
          aria-label={text('回复模板')}
          spellCheck={false}
          wrapperClassName={dc('demo-editor-field')}
          renderSummary={(counts) =>
            text(
              `${counts.lines} 行 · ${counts.blank} 个空白行`,
              `${counts.lines} lines · ${counts.blank} blank`,
            )
          }
        />
      </Demo>
    </>
  )
}
