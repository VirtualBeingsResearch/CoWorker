import { MAX_ROOM_FILE_BYTES, ROOM_DOWNLOAD_PATH, ROOM_UPLOAD_PATH } from '../wire.js'
import type { RoomsPanelProps } from './rooms/types.js'

export const uploadRoomAttachment: NonNullable<RoomsPanelProps['uploadAttachment']> = async ({
  roomId,
  hostNodeId,
  file,
  signal,
}) => {
  if (file.size < 1 || file.size > MAX_ROOM_FILE_BYTES) throw new Error('file_size')
  const query = new URLSearchParams({ roomId, hostNodeId, filename: file.name, mime: file.type })
  const response = await fetch(`${ROOM_UPLOAD_PATH.slice(1)}?${query}`, {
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

export const renderRoomAttachments: NonNullable<RoomsPanelProps['renderAttachments']> = ({
  roomId,
  hostNodeId,
  seq,
  attachments,
}) => (
  <ul className="cwim-files">
    {attachments.map(({ attachmentId, filename, size }) => {
      const query = new URLSearchParams({ roomId, hostNodeId, seq: String(seq), attachmentId })
      return (
        <li key={attachmentId}>
          <a href={`${ROOM_DOWNLOAD_PATH.slice(1)}?${query}`} download={filename}>
            {filename}
          </a>
          <span className="cwim-muted">{Math.ceil(size / 1024)} KiB</span>
        </li>
      )
    })}
  </ul>
)
