import { useRef } from 'react';
import { useToast } from '@coworker/ui/primitives';
import { Button } from '@coworker/ui/primitives';
import { useText } from '../text';
import { Demo, Row } from '../ui';

export function ToastsSection() {
  const text = useText();
  const notify = useToast();
  const anchor = useRef<HTMLSpanElement>(null);
  return (
    <Demo
      title={['Toast 反馈', 'Toast feedback']}
      caption={[
        '成功类短反馈用 Toast（5 秒自动消失）；错误和需要处理的信息放在相关控件旁边。锚点让提示出现在发起按钮附近。',
        'Use toasts for brief success feedback (auto-dismissed after 5s); errors belong beside the relevant control. An anchor places the toast near the triggering button.',
      ]}
    >
      <Row>
        <Button size="sm" onClick={() => notify({ message: text('配置已保存', 'Configuration saved') })}>
          {text('普通提示', 'Plain toast')}
        </Button>
        <span ref={anchor} className="demo-modality">
          <Button
            size="sm"
            onClick={() =>
              notify({ message: text('已复制到剪贴板', 'Copied to clipboard'), anchor: anchor.current ?? undefined })
            }
          >
            {text('带锚点提示', 'Anchored toast')}
          </Button>
        </span>
      </Row>
    </Demo>
  );
}
