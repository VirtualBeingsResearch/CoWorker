import { dc } from '../demoStyles'
import { Button, Field, Input, Popover, Select } from '@coworker/ui/primitives'
import { useState } from 'react'
import { CommandPalette, FloatingCapsule, InspectorHeader } from '@coworker/ui/patterns'
import { HoverCard, Tooltip } from '@coworker/ui/primitives'
import { useText } from '../text'
import { Demo, Row } from '../ui'

export function OverlaysSection() {
  const text = useText()
  const [paletteOpen, setPaletteOpen] = useState(false)
  const [filter, setFilter] = useState('')
  return (
    <>
      <Demo
        title={['命令面板', 'Command palette']}
        caption={['在弹窗中搜索并选择命令。', 'Search and select commands in a dialog.']}
      >
        <Button size="sm" onClick={() => setPaletteOpen(true)}>
          {text('打开命令面板', 'Open command palette')}
        </Button>
        {paletteOpen && (
          <CommandPalette
            title={text('命令面板', 'Command palette')}
            searchLabel={text('搜索命令', 'Search commands')}
            emptyLabel={text('没有匹配项', 'No matches')}
            closeLabel={text('关闭', 'Close')}
            commands={[
              { id: 'overview', label: text('总览', 'Overview'), run: () => setPaletteOpen(false) },
            ]}
            onDismiss={() => setPaletteOpen(false)}
          />
        )}
      </Demo>
      <Demo title={['悬浮条与检视标题', 'Floating capsule and inspector heading']}>
        <InspectorHeader
          title={text('会话检视', 'Conversation inspector')}
          eyebrow={text('只读', 'Read-only')}
          close={
            <Button size="sm" variant="ghost">
              {text('关闭', 'Close')}
            </Button>
          }
        />
        <Row>
          <FloatingCapsule>
            <Button size="sm" variant="primary">
              {text('发起对话', 'Start a conversation')}
            </Button>
          </FloatingCapsule>
        </Row>
      </Demo>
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
        title={['Popover', 'Popover']}
        caption={[
          '锚定交互面板：表单、选择器、小型编辑器；内部 Select 等浮层挂进面板自身，Esc 只关面板不关外层弹窗。',
          'An anchored interactive panel for forms, pickers and editors; nested Selects portal into the panel and Escape closes only the panel.',
        ]}
      >
        <Popover
          label={text('过滤条件', 'Filter options')}
          minWidth={260}
          content={({ close }) => (
            <form
              className={dc('demo-stage-col')}
              onSubmit={(event) => {
                event.preventDefault()
                close()
              }}
            >
              <Field label={text('关键词', 'Keyword')}>
                {(props) => (
                  <Input
                    {...props}
                    value={filter}
                    onChange={(event) => setFilter(event.currentTarget.value)}
                  />
                )}
              </Field>
              <Select
                name="demo-popover-kind"
                aria-label={text('类型', 'Kind')}
                defaultValue="all"
                options={[
                  { value: 'all', label: text('全部', 'All') },
                  { value: 'open', label: text('进行中', 'Open') },
                  { value: 'done', label: text('已完成', 'Done') },
                ]}
              />
              <Row>
                <Button size="sm" variant="ghost" onClick={close}>
                  {text('收起', 'Collapse')}
                </Button>
                <Button size="sm" type="submit" variant="primary">
                  {text('应用', 'Apply')}
                </Button>
              </Row>
            </form>
          )}
        >
          {(trigger) => (
            <Button {...trigger} size="sm" aria-label={text('过滤条件', 'Filter options')}>
              {text('打开过滤面板', 'Open filter panel')}
            </Button>
          )}
        </Popover>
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
  )
}
