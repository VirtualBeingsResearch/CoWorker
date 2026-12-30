import { ChevronDown, ChevronUp, GripVertical } from 'lucide-react'
import { useRef, useState } from 'react'
import { Button, Switch } from '@coworker/ui/primitives'
import { SEARCH_BACKEND_BY_ID, searchBackendOrder } from './searchConfig.js'
import styles from './webSearch.module.css'

export interface SearchBackendOrderEditorProps {
  readonly value: Readonly<Record<string, unknown>>
  readonly onChange: (key: string, next: unknown) => void
  readonly t: (key: string, values?: Readonly<Record<string, string | number>>) => string
  readonly heading?: boolean
}

export function SearchBackendOrderEditor({
  value,
  onChange,
  t,
  heading = true,
}: SearchBackendOrderEditorProps) {
  const order = searchBackendOrder(value.provider_order)
  const disabled = new Set(
    Array.isArray(value.disabled_providers) ? value.disabled_providers.map(String) : [],
  )
  const dragIndex = useRef<number | null>(null)
  const [dragging, setDragging] = useState<string | null>(null)
  const [overIndex, setOverIndex] = useState<number | null>(null)

  const reorder = (from: number, to: number) => {
    if (from === to || from < 0 || to < 0 || to >= order.length) return
    const next = order.slice()
    const [item] = next.splice(from, 1)
    if (item === undefined) return
    next.splice(to, 0, item)
    onChange('provider_order', next)
  }

  const toggle = (name: string, enabled: boolean) => {
    onChange(
      'disabled_providers',
      order.filter((item) => (item === name ? !enabled : disabled.has(item))),
    )
  }

  const finishDrag = () => {
    dragIndex.current = null
    setDragging(null)
    setOverIndex(null)
  }

  return (
    <div className={styles.orderEditor}>
      {heading && (
        <span className={styles.orderEditorHeading}>{t('section.order.editor_heading')}</span>
      )}
      <div className={styles.orderList} role="list">
        {order.map((name, index) => {
          const backend = SEARCH_BACKEND_BY_ID.get(name)
          const label = backend ? t(backend.labelKey) : name
          const rowClass = [
            styles.orderRow,
            disabled.has(name) ? styles.orderRowDisabled : '',
            dragging === name ? styles.orderRowDragging : '',
            overIndex === index && dragging && dragging !== name ? styles.orderRowDropTarget : '',
          ]
            .filter(Boolean)
            .join(' ')
          return (
            <div
              className={rowClass}
              key={name}
              role="listitem"
              title={t('section.order.drag_title', { name: label })}
              draggable
              onDragStart={(event) => {
                const target = event.target as HTMLElement
                if (target.closest('input, button')) {
                  event.preventDefault()
                  return
                }
                dragIndex.current = index
                event.dataTransfer.effectAllowed = 'move'
                event.dataTransfer.setData('text/plain', name)
                if (event.currentTarget instanceof HTMLElement) {
                  event.dataTransfer.setDragImage(event.currentTarget, 28, 20)
                }
                setDragging(name)
              }}
              onDragEnd={finishDrag}
              onDragOver={(event) => {
                event.preventDefault()
                event.dataTransfer.dropEffect = 'move'
                if (overIndex !== index) setOverIndex(index)
              }}
              onDrop={(event) => {
                event.preventDefault()
                const from = dragIndex.current
                if (from !== null) reorder(from, index)
                finishDrag()
              }}
            >
              <span className={styles.orderGrip} aria-hidden="true">
                <GripVertical size={16} />
              </span>
              <div className={styles.orderSwitchWrap}>
                <Switch
                  checked={!disabled.has(name)}
                  onChange={(event) => toggle(name, event.target.checked)}
                >
                  {label}
                </Switch>
              </div>
              <div className={styles.orderMove}>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={index === 0}
                  aria-label={t('section.order.move_up', { name: label })}
                  onClick={() => reorder(index, index - 1)}
                >
                  <ChevronUp size={14} />
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={index === order.length - 1}
                  aria-label={t('section.order.move_down', { name: label })}
                  onClick={() => reorder(index, index + 1)}
                >
                  <ChevronDown size={14} />
                </Button>
              </div>
            </div>
          )
        })}
      </div>
      <small className={styles.orderEditorHint}>{t('section.order.editor_hint')}</small>
    </div>
  )
}
