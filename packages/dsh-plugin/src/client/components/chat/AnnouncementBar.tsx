import * as React from 'react'
import { Markdown, markdownLabels } from '../markdown.js'
import { CollapsibleSection } from '../ui.js'
import type { RoomPanelProps } from './roomPanels.js'

export function AnnouncementBar({ room, t }: RoomPanelProps): React.ReactElement | null {
  const labels = React.useMemo(() => markdownLabels(t), [t])
  const announcement = room.announcement
  if (!announcement?.content) return null
  return (
    <CollapsibleSection
      title={t('room.announcement')}
      description={announcement.content.replace(/\s+/gu, ' ').slice(0, 120)}
    >
      <Markdown text={announcement.content} labels={labels} />
      <small>
        {announcement.updated_by} · {new Date(announcement.updated_at).toLocaleString()} · v
        {announcement.version}
      </small>
    </CollapsibleSection>
  )
}
