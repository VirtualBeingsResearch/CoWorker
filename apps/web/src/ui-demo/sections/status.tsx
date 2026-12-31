import { dc } from '../demoStyles'
import { Button } from '@coworker/ui/primitives'
import {
  ConnectionIndicator,
  EmptyState,
  LoadingState,
  ShortcutKeys,
  StateDot,
  Tag,
} from '@coworker/ui/primitives'
import { useText } from '../text'
import { Demo, Row } from '../ui'

export function StatusSection() {
  const text = useText()
  return (
    <>
      <Demo
        title={['Tag 色调', 'Tag tones']}
        caption={[
          'Tag 只做只读标注；需要交互的筛选请用 Pill。',
          'Tag is read-only labelling; use Pill for interactive filters.',
        ]}
      >
        <Row>
          <Tag>{text('中性', 'Neutral')}</Tag>
          <Tag tone="accent">{text('强调', 'Accent')}</Tag>
          <Tag tone="success">{text('成功', 'Success')}</Tag>
          <Tag tone="warning">{text('警告', 'Warning')}</Tag>
          <Tag tone="danger">{text('危险', 'Danger')}</Tag>
          <Tag tone="muted">{text('弱化', 'Muted')}</Tag>
          <Tag tone="info">{text('信息', 'Info')}</Tag>
          <Tag tone="attention">{text('关注', 'Attention')}</Tag>
          <Tag shape="pill" tone="accent" dot>
            {text('胶囊形态', 'Pill shape')}
          </Tag>
          <Tag shape="pill" tone="success" dot>
            {text('运行中', 'Running')}
          </Tag>
        </Row>
      </Demo>
      <Demo
        title={['状态点与连接指示', 'State dots and connection indicator']}
        caption={[
          '独立出现的点要提供文字说明；成对出现时点保持装饰。',
          'A standalone dot needs a label; beside matching text it stays decorative.',
        ]}
      >
        <Row>
          <StateDot tone="success" label={text('在线', 'Online')} />
          <StateDot tone="neutral" label={text('离线', 'Offline')} />
          <ConnectionIndicator tone="success" label={text('中继已连接', 'Relay connected')} />
          <ConnectionIndicator tone="warning" label={text('正在重连', 'Reconnecting')} />
          <ConnectionIndicator tone="danger" label={text('已断开', 'Disconnected')} />
        </Row>
      </Demo>
      <Demo title={['快捷键展示', 'Shortcut keys']}>
        <Row>
          <ShortcutKeys>⌘K</ShortcutKeys>
          <ShortcutKeys>Ctrl+Shift+V</ShortcutKeys>
        </Row>
      </Demo>
      <Demo
        title={['空态与加载态', 'Empty and loading states']}
        caption={[
          '空态可携带动作并宣布变化；加载态始终是 status 区域。',
          'Empty states may carry an action and announce changes; loading states are always status regions.',
        ]}
        flow="col"
      >
        <Row>
          <div className={dc('demo-labeled-sample')}>
            <EmptyState
              message={text('还没有房间', 'No rooms yet')}
              action={<Button size="sm">{text('创建第一个房间', 'Create the first room')}</Button>}
            />
            <p className={dc('demo-caption')}>{text('空态与动作', 'Empty state with an action')}</p>
          </div>
          <div className={dc('demo-labeled-sample')}>
            <EmptyState
              announce
              align="center"
              message={text('没有匹配的结果', 'No matching results')}
            />
            <p className={dc('demo-caption')}>{text('无结果空态', 'No-results empty state')}</p>
          </div>
          <div className={dc('demo-labeled-sample')}>
            <LoadingState
              align="center"
              message={text('正在加载人物目录…', 'Loading the people directory…')}
            />
            <p className={dc('demo-caption')}>{text('加载态', 'Loading state')}</p>
          </div>
        </Row>
      </Demo>
    </>
  )
}
