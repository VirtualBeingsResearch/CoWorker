import { useRef, useState } from 'react';
import { MoreHorizontal } from 'lucide-react';
import { IconButton, Menu, MenuGroup, MenuRow, MenuSurface } from '@coworker/ui/primitives';
import { useText } from '../text';
import { Demo, Row } from '../ui';

export function MenusSection() {
  const text = useText();
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);

  function dismiss() {
    setOpen(false);
    trigger.current?.focus();
  }

  return (
    <>
      <Demo
        title={['MenuSurface 材质', 'MenuSurface material']}
        caption={[
          '不带 container 时就地渲染，是菜单与选择列表共享的表面材质。',
          'Without a container it renders inline — the shared surface material behind menus and choice lists.',
        ]}
      >
        <MenuSurface className="demo-menu-surface">
          <strong>{text('就地表面', 'Inline surface')}</strong>
          <span className="demo-caption">
            {text('适合附着在已有布局中的内容。', 'Suited to content attached inside an existing layout.')}
          </span>
        </MenuSurface>
      </Demo>
      <Demo
        title={['Menu 行菜单', 'Row menu']}
        caption={[
          'Esc 或 Tab 关闭，方向键在行间移动；禁用的 MenuRow 吞掉点击；关闭后把焦点还给触发器。',
          'Escape and Tab dismiss, arrows move between rows; disabled MenuRow entries swallow clicks; focus returns to the trigger on close.',
        ]}
      >
        <Row>
          <span className="demo-menu-anchor">
            <IconButton
              ref={trigger}
              aria-label={text('会话操作')}
              aria-haspopup="menu"
              aria-expanded={open}
              onClick={() => setOpen(true)}
            >
              <MoreHorizontal size={15} />
            </IconButton>
            {open && (
              <Menu aria-label={text('会话操作')} onDismiss={dismiss}>
                <MenuRow onClick={dismiss}>{text('打开会话', 'Open conversation')}</MenuRow>
                <MenuGroup>
                  <MenuRow onClick={dismiss}>{text('重命名别名', 'Rename alias')}</MenuRow>
                  <MenuRow disabled>{text('置顶（不可用）', 'Pin (unavailable)')}</MenuRow>
                </MenuGroup>
                <MenuRow onClick={dismiss}>{text('归档', 'Archive')}</MenuRow>
              </Menu>
            )}
          </span>
          <span className="demo-caption">{text('菜单在当前行内展开。', 'The menu expands inline beside the trigger.')}</span>
        </Row>
      </Demo>
    </>
  );
}
