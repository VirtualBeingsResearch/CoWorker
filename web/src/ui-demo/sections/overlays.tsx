import { Button } from '@coworker/ui/primitives';
import { HoverCard, Tooltip } from '@coworker/ui/primitives';
import { useText } from '../text';
import { Demo, Row } from '../ui';

export function OverlaysSection() {
  const text = useText();
  return (
    <>
      <Demo
        title={['Tooltip', 'Tooltip']}
        caption={[
          '悬停 350ms 或键盘聚焦时出现，Esc 关闭；内容只读且简短。',
          'Opens after a 350ms hover or keyboard focus, closes with Escape; keep content read-only and short.',
        ]}
      >
        <Row>
          <Tooltip content={text('刷新精灵状态', 'Refresh sprite status')}>
            {({ ref, ...trigger }) => (
              <Button {...trigger} ref={ref} size="sm" onClick={() => trigger.onClick()}>
                {text('悬停或聚焦我', 'Hover or focus me')}
              </Button>
            )}
          </Tooltip>
          <Tooltip content={text('纯文本触发元素也可以', 'Plain trigger elements work too')}>
            {({ ref, ...trigger }) => (
              <span {...trigger} ref={ref} tabIndex={0} role="button">
                {text('聚焦型提示', 'Focus hint')}
              </span>
            )}
          </Tooltip>
        </Row>
      </Demo>
      <Demo
        title={['HoverCard', 'HoverCard']}
        caption={[
          '悬停预览补充信息，点击可钉住；交互内容请放进对话框而不是卡片。',
          'Previews supplemental information and pins on click; interactive content belongs in a dialog instead.',
        ]}
      >
        <Row>
          <HoverCard
            content={
              <bdi>node-a7f3 · {text('上次同步 3 分钟前', 'last synced 3 minutes ago')}</bdi>
            }
          >
            {({ ref, ...trigger }) => (
              <Button {...trigger} ref={ref} variant="ghost" size="sm">
                <bdi>{text('查看宿主节点', 'View host node')}</bdi>
              </Button>
            )}
          </HoverCard>
        </Row>
      </Demo>
    </>
  );
}
