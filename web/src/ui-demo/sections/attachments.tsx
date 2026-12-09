import { useState } from 'react';
import {
  AttachmentPicker,
  PendingAttachments,
  hasOversizeAttachments,
  type PendingAttachment,
} from '@coworker/ui/patterns';
import { FileInput } from '@coworker/ui/primitives';
import { useText } from '../text';
import { Demo, Row } from '../ui';

const DEMO_LIMIT = 1024;

function demoFile(name: string, size: number) {
  return new File([new Uint8Array(size)], name);
}

export function AttachmentsSection() {
  const text = useText();
  const [entries, setEntries] = useState<PendingAttachment[]>([
    { key: 0, file: demoFile('notes.txt', 600) },
    { key: 1, file: demoFile('movie.mp4', 2_500_000) },
  ]);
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
        sizeError={text('所选文件超出 1 KB 演示上限。', 'A selected file exceeds the 1 KB demo limit.')}
      />
    </Demo>
  );
}
