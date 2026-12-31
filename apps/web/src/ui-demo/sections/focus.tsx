import { dc } from '../demoStyles'
import { useEffect, useRef, useState } from 'react'
import { focusWithoutRing, usePortalContainer } from '@coworker/ui'
import { Input, Tag } from '@coworker/ui/primitives'
import { useText } from '../text'
import { Demo, Row } from '../ui'

export function FocusSection() {
  const text = useText()
  const [modality, setModality] = useState('')
  const [portalTag, setPortalTag] = useState('')
  const field = useRef<HTMLInputElement>(null)
  const portal = usePortalContainer(null)

  useEffect(() => {
    const root = document.documentElement
    const sync = () => setModality(root.dataset.inputModality ?? '')
    sync()
    document.addEventListener('focusin', sync, true)
    document.addEventListener('pointerdown', sync, true)
    return () => {
      document.removeEventListener('focusin', sync, true)
      document.removeEventListener('pointerdown', sync, true)
    }
  }, [])

  useEffect(() => {
    setPortalTag(portal?.tagName ?? '')
  }, [portal])

  return (
    <>
      <Demo
        title={['输入模态与焦点环', 'Input modality and focus rings']}
        caption={[
          'Web 与 DSH 都在文档根元素发布 data-input-modality：指针点击不画焦点环，键盘导航恢复；文字输入控件始终保留反馈。',
          'Web and DSH both publish data-input-modality on the document root: pointer clicks paint no ring, keyboard navigation restores it; text-entry controls always keep feedback.',
        ]}
      >
        <Row>
          <span className={dc('demo-modality')}>
            {text('当前模态：', 'Current modality:')}
            {modality ? (
              <Tag tone="accent">{modality}</Tag>
            ) : (
              <Tag tone="muted">{text('未设置', 'unset')}</Tag>
            )}
          </span>
          <label className={dc('demo-check')} htmlFor="demo-focus-input">
            {text('试着用鼠标和 Tab 分别聚焦：', 'Focus with the mouse and with Tab:')}
            <Input
              id="demo-focus-input"
              placeholder={text('文字输入保留焦点反馈', 'Text inputs keep focus feedback')}
            />
          </label>
        </Row>
      </Demo>
      <Demo
        title={['程序化聚焦', 'Programmatic focus']}
        caption={[
          'focusWithoutRing 让自动聚焦不画环，键盘移动后自动恢复默认行为。',
          'focusWithoutRing focuses without painting the ring; normal behaviour returns after keyboard navigation.',
        ]}
      >
        <Row>
          <button
            type="button"
            className={dc('demo-master-row')}
            onClick={() => field.current && focusWithoutRing(field.current)}
          >
            {text('静默聚焦输入框', 'Focus the field silently')}
          </button>
          <Input ref={field} placeholder={text('目标输入框', 'Target field')} />
        </Row>
      </Demo>
      <Demo
        title={['浮层挂载点', 'Portal container']}
        caption={[
          'usePortalContainer 返回浮层的挂载元素：这里是 PortalProvider 提供的 document.body；对话框内会改挂到弹窗自身。',
          'usePortalContainer returns where floating surfaces mount: here document.body from PortalProvider; inside a dialog it resolves to the dialog itself.',
        ]}
      >
        <span className={dc('demo-modality')}>
          {text('当前挂载点：', 'Current container:')}
          <Tag tone="neutral">{portalTag || '—'}</Tag>
        </span>
      </Demo>
    </>
  )
}
