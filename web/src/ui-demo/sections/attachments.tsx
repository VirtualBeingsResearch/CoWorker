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
  ]);
  return (
    <Demo
      title={['附件选择与文件字段', 'Attachment picking and file fields']}
      caption={[
        '页面持有待发列表与上传流程；组件只负责选择容量、稳定列表键、移除操作与超限提示。演示上限 1 KB，选择更大的文件即可看到提示。',
        'The page owns pending entries and the upload flow; the shared parts cover capacity, stable list keys, removal and the oversize alert. Demo limit is 1 KB — pick a larger file to see it.',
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
