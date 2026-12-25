/** Hosted attachment authorization and upload quota lookup. */

import type { ImAttachmentManifest } from '../attachments.js'
import { isImAttachmentManifest } from '../attachments.js'
import { roomArchived } from '../roomState.js'
import { RoomServiceMembership } from './membership.js'

export abstract class RoomServiceAttachments extends RoomServiceMembership {
  /** Return a manifest only for an active hosted message and an eligible authenticated reader. */
  hostedAttachment(
    roomId: string,
    attachmentId: string,
    requesterNodeId: string,
  ): ImAttachmentManifest | undefined {
    const room = this.hosted.get(roomId)
    if (!room || room.deleted) return undefined
    const readers = this.activeMembers(room).filter((member) => member.node_id === requesterNodeId)
    for (const message of room.messages) {
      if (
        message.recalled_at ||
        !readers.some((reader) => reader.history_visible_from_seq <= message.seq)
      )
        continue
      const manifest = message.attachments.find(
        (entry): entry is ImAttachmentManifest =>
          isImAttachmentManifest(entry) &&
          entry.attachment_id === attachmentId &&
          entry.room_id === roomId &&
          entry.target_node_id === this.node &&
          entry.source_node_id === message.speaker_node_id,
      )
      if (manifest) return structuredClone(manifest)
    }
    return undefined
  }

  async roomUploadLimit(id: string, node: string, actor: string) {
    const r = this.hosted.get(id)
    return r &&
      !r.deleted &&
      !roomArchived(r, this.now()) &&
      r.kind !== 'space' &&
      this.activeMembers(r).some(
        (m) =>
          m.node_id === node &&
          m.actor === actor &&
          (r.post_policy === 'all' || m.role !== 'member' || r.allow_comments),
      )
      ? r.max_attachment_bytes
      : undefined
  }
}
