/**
 * Pure, dependency-free helpers a channel plugin needs alongside the runtime
 * context: error description, attachment naming, and the structured cut point
 * of a partially delivered reply. Localized wording stays with the caller
 * (plugins translate through `@coworker/i18n`), so this module never depends
 * on the runtime.
 */

import path from 'node:path'

import type { ProgressTailDelivery } from './progress.js'

/** Sanitizes an untrusted attachment filename into a safe single path segment. */
export function safeAttachmentFilename(value: string, fallback = 'attachment'): string {
  const leaf = value.split(/[\\/]+/).pop() ?? ''
  const cleaned = leaf
    // eslint-disable-next-line no-control-regex -- control bytes must never reach a filename
    .replace(/[\x00-\x1f]/g, '')
    .replace(/[<>:"/\\|?*]/g, '-')
    .replace(/^[\s.]+|[\s.]+$/g, '')
  return cleaned || fallback
}

/** Resolves an outbound attachment path inside the caller's workspace sandbox. */
export function resolveOutboundAttachmentPath(rawPath: string, workspaceRoot?: string): string {
  const cleaned = rawPath.trim()
  if (!cleaned) return ''
  if (path.isAbsolute(cleaned)) return cleaned
  if (workspaceRoot?.trim()) return path.resolve(workspaceRoot, cleaned)
  return path.resolve(cleaned)
}

/** The message of an arbitrary send failure, stringified for a notice. */
export function describeSendError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** An attachment the sandbox refused (bad path, oversized, unreadable). */
export class AttachmentValidationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'AttachmentValidationError'
  }
}

/** Human-facing name of an outbound attachment: basename of filename/path. */
export function attachmentDisplayName(attachment: Record<string, unknown>): string {
  const raw = String(attachment['filename'] ?? attachment['path'] ?? '').trim()
  const base = raw ? path.basename(raw) : ''
  return base || String(attachment['type'] ?? 'attachment')
}

/** Where a partially delivered reply stopped: the first missing piece. */
export type DeliveryCutPoint =
  | { kind: 'text'; /** Collapsed preview of the first unsent text chunk. */ preview: string }
  | { kind: 'attachment'; /** Display name of the first unsent attachment. */ filename: string }

/**
 * Names the first piece of content that never reached the recipient
 * (Python `cut_point_note`). Structured so the caller localizes it:
 * `text` renders the cut-preview notice, `attachment` the cut-attachment one.
 */
export function deliveryCutPoint(
  chunks: readonly string[],
  attachments: readonly Record<string, unknown>[],
  delivery: ProgressTailDelivery,
): DeliveryCutPoint {
  if (delivery.chunksSent < delivery.chunksTotal) {
    const firstMissingChunk = chunks[delivery.chunksSent + 1] ?? ''
    return { kind: 'text', preview: collapsePreview(firstMissingChunk) }
  }
  const firstMissingAttachment = attachments[delivery.attachmentsSent] ?? {}
  return { kind: 'attachment', filename: attachmentDisplayName(firstMissingAttachment) }
}

const CUT_PREVIEW_LIMIT = 60

function collapsePreview(text: string, limit = CUT_PREVIEW_LIMIT): string {
  const collapsed = text.split(/\s+/).join(' ').trim()
  if (collapsed.length <= limit) return collapsed
  return `${collapsed.slice(0, limit)}…`
}
