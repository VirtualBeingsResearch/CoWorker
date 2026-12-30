import { dc } from '../demoStyles'
import { useRef, useState } from 'react'
import { MoreHorizontal } from 'lucide-react'
import { usePortalContainer } from '@coworker/ui'
import { Button, IconButton, Menu, MenuGroup, MenuRow, MenuSurface } from '@coworker/ui/primitives'
import { useText } from '../text'
import { Demo, Row } from '../ui'

export function MenusSection() {
  const text = useText()
  const [open, setOpen] = useState(false)
  const [floating, setFloating] = useState(false)
  const trigger = useRef<HTMLButtonElement>(null)
  const floatingTrigger = useRef<HTMLButtonElement>(null)
  const portal = usePortalContainer(null)

  // Esc 关闭时浏览器焦点仍在原处附近，还给触发器；Tab 与外点关闭时焦点已经
  // 离开或从未进入菜单，再抢回去会打断用户。
  function dismiss(reason: 'escape' | 'tab' | 'outside') {
    setOpen(false)
    if (reason === 'escape') trigger.current?.focus()
  }
  function dismissFloating(reason: 'escape' | 'tab' | 'outside') {
    setFloating(false)
    if (reason === 'escape') floatingTrigger.current?.focus()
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
        <MenuSurface className={dc('demo-menu-surface')}>
          <strong>{text('就地表面', 'Inline surface')}</strong>
          <span className={dc('demo-caption')}>
            {text(
              '适合附着在已有布局中的内容。',
              'Suited to content attached inside an existing layout.',
            )}
          </span>
        </MenuSurface>
      </Demo>
      <Demo
        title={['Menu 行菜单', 'Row menu']}
        caption={[
          'Esc、Tab 或点击菜单和触发器之外的区域关闭，方向键在可用行之间移动并跳过禁用行；关闭后仅 Esc 把焦点还给触发器。',
          'Escape, Tab, or a press outside the menu and its trigger dismisses; arrows move between enabled rows and skip disabled ones; only Escape returns focus to the trigger.',
        ]}
      >
        <Row>
          <span className={dc('demo-menu-anchor')}>
            <IconButton
              ref={trigger}
              aria-label={text('会话操作')}
              aria-haspopup="menu"
              aria-expanded={open}
              onClick={() => setOpen((value) => !value)}
            >
              <MoreHorizontal size={15} />
            </IconButton>
            {open && (
              <Menu aria-label={text('会话操作')} onDismiss={dismiss}>
                <MenuRow onClick={() => dismiss('escape')}>
                  {text('打开会话', 'Open conversation')}
                </MenuRow>
                <MenuGroup>
                  <MenuRow onClick={() => dismiss('escape')}>
                    {text('重命名别名', 'Rename alias')}
                  </MenuRow>
                  <MenuRow disabled>{text('置顶（不可用）', 'Pin (unavailable)')}</MenuRow>
                </MenuGroup>
                <MenuRow onClick={() => dismiss('escape')}>{text('归档', 'Archive')}</MenuRow>
              </Menu>
            )}
          </span>
          <span className={dc('demo-caption')}>
            {text('菜单在当前行内展开。', 'The menu expands inline beside the trigger.')}
          </span>
        </Row>
      </Demo>
      <Demo
        title={['浮动菜单', 'Floating menu']}
        caption={[
          '传入 container 与 anchor 后菜单穿过裁剪容器悬浮在触发器旁，贴近视口边缘时自动翻转。',
          'With container and anchor the menu floats beside its trigger through clipping ancestors and flips near the viewport edge.',
        ]}
      >
        <Button
          ref={floatingTrigger}
          variant="ghost"
          size="sm"
          aria-haspopup="menu"
          aria-expanded={floating}
          onClick={() => setFloating((value) => !value)}
        >
          {text('从底部展开菜单', 'Open near the bottom')}
        </Button>
        {floating && portal && (
          <Menu
            container={portal}
            anchor={floatingTrigger.current}
            aria-label={text('浮动菜单')}
            onDismiss={dismissFloating}
          >
            <MenuRow onClick={() => dismissFloating('escape')}>
              {text('复制链接', 'Copy link')}
            </MenuRow>
            <MenuRow onClick={() => dismissFloating('escape')}>
              {text('在浏览器打开', 'Open in browser')}
            </MenuRow>
            <MenuRow disabled>{text('下载（不可用）', 'Download (unavailable)')}</MenuRow>
          </Menu>
        )}
      </Demo>
    </>
  )
}
