import { dc } from '../demoStyles'
import { useRef } from 'react'
import { Button, useToast } from '@coworker/ui/primitives'
import { useText } from '../text'
import { Demo, Row } from '../ui'

export function ToastsSection() {
  const text = useText()
  const notify = useToast()
  const anchor = useRef<HTMLSpanElement>(null)
  return (
    <Demo
      title={['Toast 反馈', 'Toast feedback']}
      caption={[
        '成功类短反馈用 Toast（5 秒自动消失，队列最多 3 条，重复动作也会逐条播报）；错误和需要处理的信息放在相关控件旁边。带锚点的提示悬浮在触发器旁而不是底部。',
        'Use toasts for brief success feedback (auto-dismissed after 5s, at most 3 stacked, repeats re-announced); errors belong beside the relevant control. Anchored toasts float beside their trigger instead of the bottom viewport.',
      ]}
    >
      <Row>
        <Button
          size="sm"
          onClick={() => notify({ message: text('配置已保存', 'Configuration saved') })}
        >
          {text('连点两次试试队列', 'Queue two toasts')}
        </Button>
        <Button
          size="sm"
          onClick={() =>
            notify({ message: text('队列里第二条消息', 'Second message in the queue') })
          }
        >
          {text('再发一条', 'Send another')}
        </Button>
        <span ref={anchor} className={dc('demo-modality')}>
          <Button
            size="sm"
            onClick={() =>
              notify({
                message: text('已复制到剪贴板', 'Copied to clipboard'),
                anchor: anchor.current ?? undefined,
              })
            }
          >
            {text('带锚点提示', 'Anchored toast')}
          </Button>
        </span>
      </Row>
    </Demo>
  )
}
