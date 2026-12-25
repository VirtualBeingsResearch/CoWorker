import {
  DmAttachments as SharedDmAttachments,
  RoomAttachments as SharedRoomAttachments,
  type AttachmentRef,
  type RoomsPanelProps,
} from '@coworker/ui/im'
import {
  DM_DOWNLOAD_PATH,
  DM_UPLOAD_PATH,
  MAX_DM_FILE_BYTES,
  MAX_ROOM_FILE_BYTES,
  ROOM_DOWNLOAD_PATH,
  ROOM_UPLOAD_PATH,
} from '../wire.js'
import type { Translate } from './index.js'

async function uploadTo(url: string, file: File, maxBytes: number, signal: AbortSignal) {
  if (file.size < 1 || file.size > maxBytes) throw new Error('file_size')
  const response = await fetch(url, {
    method: 'POST',
    body: file,
    signal: AbortSignal.any([signal, AbortSignal.timeout(60_000)]),
  })
  if (!response.ok) throw new Error('upload_failed')
  const data: unknown = await response.json()
  if (
    !data ||
    typeof data !== 'object' ||
    !('attachment_id' in data) ||
    typeof data.attachment_id !== 'string'
  )
    throw new Error('invalid_upload_response')
  return { attachmentId: data.attachment_id }
}

export const uploadRoomAttachment: NonNullable<RoomsPanelProps['uploadAttachment']> = async ({
  roomId,
  hostNodeId,
  file,
  signal,
}) => {
  const query = new URLSearchParams({ roomId, hostNodeId, filename: file.name, mime: file.type })
  return uploadTo(`${ROOM_UPLOAD_PATH.slice(1)}?${query}`, file, MAX_ROOM_FILE_BYTES, signal)
}

export async function uploadDmAttachment({
  peerNodeId,
  file,
  signal,
}: {
  peerNodeId: string
  file: File
  signal: AbortSignal
}) {
  const query = new URLSearchParams({ peerNodeId, filename: file.name, mime: file.type })
  return uploadTo(`${DM_UPLOAD_PATH.slice(1)}?${query}`, file, MAX_DM_FILE_BYTES, signal)
}

export function RoomAttachments(
  props: Parameters<NonNullable<RoomsPanelProps['renderAttachments']>>[0] & { t: Translate },
) {
  return <SharedRoomAttachments {...props} downloadPath={ROOM_DOWNLOAD_PATH.slice(1)} />
}

export function DmAttachments(props: {
  peerNodeId: string
  actorId: string
  messageId: string
  attachments: readonly AttachmentRef[]
  t: Translate
}) {
  return <SharedDmAttachments {...props} downloadPath={DM_DOWNLOAD_PATH.slice(1)} />
}
