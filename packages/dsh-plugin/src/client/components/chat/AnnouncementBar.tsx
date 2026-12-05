import * as React from 'react'
import { IconChevronDownOutlineRegular, IconChevronRightOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import type { MarkdownLabels } from '@deepseek-ai/dsh-client-ui-primitives'
import type { RoomAnnouncementView } from '../../types.js'
import { Markdown } from '../markdown.js'
import { Button, colors } from '../ui.js'
import type { Translate } from './shared.js'

/**
 * Single-line announcement strip between the room header and the transcript.
 * Collapsed it shows a quiet summary; expanding reveals the full Markdown and
 * the updater/version metadata.
 */
export function AnnouncementBar(props: {
  t: Translate
  announcement: RoomAnnouncementView
  labels: MarkdownLabels
}): React.ReactElement | null {
  const { t, announcement, labels } = props
  const [open, setOpen] = React.useState(false)
  const content = announcement.content ?? ''
  if (!content.trim()) return null
  const summary = content.replace(/\s+/g, ' ').trim()
  const meta = [
    announcement.updated_by_name || announcement.updated_by || '',
    announcement.updated_at ? new Date(announcement.updated_at).toLocaleString() : '',
    announcement.version ? `v${announcement.version}` : '',
  ]
    .filter(Boolean)
    .join(' · ')
  return React.createElement(
    'div',
    {
      className: `cw-announcement-bar${open ? ' is-open' : ''}`,
      role: 'note',
      'aria-label': t('room.announcement'),
    },
    React.createElement(
      'span',
      {
        style: { flex: '0 0 auto', color: colors.brand, display: 'inline-flex', marginTop: 2 },
        'aria-hidden': true,
      },
      '📌',
    ),
    React.createElement(
      'div',
      { style: { flex: 1, minWidth: 0 } },
      React.createElement(
        Button,
        {
          variant: 'ghost',
          onClick: () => setOpen((value) => !value),
          'aria-expanded': open,
          className: 'cw-announcement-toggle',
          style: {
            display: 'flex',
            alignItems: 'center',
            gap: 6,
            width: '100%',
            height: 'auto',
            minHeight: 0,
            padding: 0,
            border: 'none',
            background: 'transparent',
            color: 'inherit',
            font: 'inherit',
            fontWeight: 400,
            textAlign: 'left',
          },
        },
        React.createElement(
          'span',
          { className: 'cw-announcement-summary' },
          open ? t('room.announcementHide') : summary,
        ),
        open
          ? React.createElement(IconChevronDownOutlineRegular, { size: 12 })
          : React.createElement(IconChevronRightOutlineRegular, { size: 12 }),
      ),
      open
        ? React.createElement(
            React.Fragment,
            null,
            React.createElement(
              'div',
              { className: 'cw-announcement-body' },
              React.createElement(Markdown, { text: content, labels }),
            ),
            meta
              ? React.createElement('div', { className: 'cw-announcement-meta' }, meta)
              : null,
          )
        : null,
    ),
  )
}
