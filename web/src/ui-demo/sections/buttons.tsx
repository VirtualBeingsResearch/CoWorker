import { RefreshCw, Send, Trash2 } from 'lucide-react';
import { Button, IconButton, Tooltip } from '@coworker/ui/primitives';
import { useText } from '../text';
import { Demo, Row } from '../ui';

export function ButtonsSection() {
  const text = useText();
  return (
    <>
      <Demo
        title={['四种外观', 'Variants']}
        caption={[
          'outline 为默认；primary 一页内少量使用；ghost 用于工具栏；danger 只用于破坏性操作。',
          'outline is the default; primary sparingly; ghost in toolbars; danger only for destructive actions.',
        ]}
      >
        <Row>
          <Button>{text('次要操作', 'Secondary')}</Button>
          <Button variant="primary">{text('主要操作', 'Primary')}</Button>
          <Button variant="ghost">{text('轻量操作', 'Ghost')}</Button>
          <Button variant="danger">{text('删除', 'Delete')}</Button>
        </Row>
        <Row>
          <Button size="sm">{text('小号', 'Small')}</Button>
          <Button size="md">{text('常规', 'Regular')}</Button>
          <Button disabled>{text('禁用', 'Disabled')}</Button>
          <Button variant="primary" disabled>
            {text('禁用主要', 'Disabled primary')}
          </Button>
        </Row>
      </Demo>
      <Demo
        title={['图标按钮配合 Tooltip', 'Icon buttons with Tooltip']}
        caption={[
          'IconButton 必须带无障碍名称，可见提示交给 Tooltip；点击后提示收起。',
          'IconButton always carries an accessible name; Tooltip provides the visible hint and closes on click.',
        ]}
      >
        <Row>
          <Tooltip content={text('刷新数据', 'Refresh data')}>
            {({ ref, ...trigger }) => (
              <IconButton
                {...trigger}
                ref={ref}
                aria-label={text('刷新数据', 'Refresh data')}
                onClick={() => trigger.onClick()}
              >
                <RefreshCw size={15} />
              </IconButton>
            )}
          </Tooltip>
          <Tooltip content={text('发送', 'Send')}>
            {({ ref, ...trigger }) => (
              <IconButton
                {...trigger}
                ref={ref}
                variant="primary"
                aria-label={text('发送', 'Send')}
                onClick={() => trigger.onClick()}
              >
                <Send size={15} />
              </IconButton>
            )}
          </Tooltip>
          <Tooltip content={text('删除草稿', 'Delete draft')}>
            {({ ref, ...trigger }) => (
              <IconButton
                {...trigger}
                ref={ref}
                variant="danger"
                aria-label={text('删除草稿', 'Delete draft')}
                onClick={() => trigger.onClick()}
              >
                <Trash2 size={15} />
              </IconButton>
            )}
          </Tooltip>
        </Row>
      </Demo>
    </>
  );
}
