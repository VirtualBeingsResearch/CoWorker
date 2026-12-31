import { dc } from '../demoStyles'
import { useState } from 'react'
import {
  AttachmentItem,
  AttachmentPicker,
  AttachmentStrip,
  PendingAttachments,
  formatAttachmentSize,
  hasOversizeAttachments,
  type PendingAttachment,
} from '@coworker/ui/patterns'
import { FileInput } from '@coworker/ui/primitives'
import { demoFile } from '../demoFiles'
import { useText } from '../text'
import { Demo, Row } from '../ui'

const DEMO_LIMIT = 1024

export function AttachmentsSection() {
  const text = useText()
  const [entries, setEntries] = useState<PendingAttachment[]>([
    { key: 0, file: demoFile('notes.txt', 600) },
    { key: 1, file: demoFile('movie.mp4', 2_500_000) },
  ])
  const oversize = hasOversizeAttachments(entries, DEMO_LIMIT)
  return (
    <Demo
      title={['附件选择与文件字段', 'Attachment picking and file fields']}
      caption={[
        '每个待发附件一张卡片：扩展名徽章、单行省略的文件名、人性化体积和图标移除按钮；超过演示上限 1 KB 的条目以危险色高亮。',
        'Each pending file is a chip: extension badge, a one-line truncated name, a human-readable size, and an icon remove button. Entries beyond the 1 KB demo limit are highlighted in the danger tone.',
      ]}
      flow="col"
    >
      <Row>
        <AttachmentPicker
          label={text('添加附件', 'Attach files')}
          count={entries.length}
          maxCount={4}
          onAdd={(added) => setEntries((current) => [...current, ...added])}
        />
        <FileInput browseLabel={text('选择文件', 'Choose file')} accept=".txt" />
      </Row>
      <PendingAttachments
        entries={entries}
        onRemove={(entry) =>
          setEntries((current) => current.filter((candidate) => candidate.key !== entry.key))
        }
        removeLabel={(file) => text(`移除 ${file.name}`, `Remove ${file.name}`)}
        maxBytes={DEMO_LIMIT}
        sizeError={text(
          '所选文件超出 1 KB 演示上限。',
          'A selected file exceeds the 1 KB demo limit.',
        )}
      />
      <AttachmentStrip layout="grid">
        <AttachmentItem>
          <a href="#attachment-demo" download="weekly-report.pdf">
            weekly-report.pdf
          </a>
        </AttachmentItem>
      </AttachmentStrip>
      <p className={dc('demo-caption')}>
        {text(
          'AttachmentItem 是通用列表项：例如已发送附件的下载链接。',
          'AttachmentItem is the generic list item, e.g. a download link for a sent attachment.',
        )}
      </p>
      <p className={dc('demo-caption')} data-demo-oversize={oversize}>
        {oversize
          ? text(
              'hasOversizeAttachments 检测到超出 1 KB 演示上限的附件。',
              'hasOversizeAttachments reports an attachment beyond the 1 KB demo limit.',
            )
          : text('所有附件都在演示上限之内。', 'Every attachment is within the demo limit.')}
      </p>
      <p className={dc('demo-caption')}>
        {text(
          `待发合计 ${formatAttachmentSize(
            entries.reduce((total, entry) => total + entry.file.size, 0),
          )}，由 formatAttachmentSize 生成人性化体积。`,
          `${formatAttachmentSize(
            entries.reduce((total, entry) => total + entry.file.size, 0),
          )} pending in total, formatted by formatAttachmentSize.`,
        )}
      </p>
    </Demo>
  )
}
