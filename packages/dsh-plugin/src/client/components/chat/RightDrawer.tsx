import * as React from 'react'
import { IconCloseOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import { IconButton } from '../ui.js'
import type { Translate } from './shared.js'
import type { DrawerMode } from './ChatHeader.js'

/** Collapsible right-hand slot; Phase 1B can add thread/board/preview modes. */
export function RightDrawer(props: {
  t: Translate
  mode: DrawerMode | null
  title: string
  onClose: () => void
  children?: React.ReactNode
}): React.ReactElement | null {
  if (!props.mode) return null
  return React.createElement(
    'aside',
    { className: 'cw-right-drawer', 'aria-label': props.title },
    React.createElement(
      'div',
      { className: 'cw-right-drawer-header' },
      React.createElement('div', { className: 'cw-right-drawer-title' }, props.title),
      React.createElement(
        IconButton,
        { title: props.t('common.close'), onClick: props.onClose },
        React.createElement(IconCloseOutlineRegular, { size: 14 }),
      ),
    ),
    React.createElement('div', { className: 'cw-right-drawer-body cw-scroll' }, props.children),
  )
}
