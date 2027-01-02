import path from 'node:path'
import { getLogger, tr } from '@coworker/core'
import type { InboundHandler } from './types.js'

const log = getLogger('channels.outboundUpload')

export const CHANNEL_UPLOAD_SOURCE = 'channel_upload'

// The validation error is a pure protocol primitive shared with plugins.
export { AttachmentValidationError } from '@coworker/channel-contracts'

import { AttachmentValidationError } from '@coworker/channel-contracts'

export interface UploadBatchStart {
  textSent: boolean
  started: string[]
  rejected: Array<[string, string]>
}

/**
 * Tracks background outbound attachment uploads for a channel runtime,
 * supporting deterministic `drain()` in tests/shutdown and `cancel()` on stop.
 */
export class UploadTracker {
  private readonly tasks = new Set<Promise<void>>()
  private controller = new AbortController()
  private cancelPromise: Promise<void> | null = null

  get signal(): AbortSignal {
    return this.controller.signal
  }

  get activeCount(): number {
    return this.tasks.size
  }

  schedule(operation: (signal: AbortSignal) => Promise<void>): void {
    const signal = this.controller.signal
    const task: Promise<void> = Promise.resolve()
      .then(() => operation(signal))
      .catch((err) => {
        if (!signal.aborted) {
          log.warn('background task failed:', err)
        }
      })
      .finally(() => {
        this.tasks.delete(task)
      })
    this.tasks.add(task)
  }

  async drain(): Promise<void> {
    while (this.tasks.size > 0) {
      const pending = [...this.tasks]
      await Promise.allSettled(pending)
      for (const item of pending) {
        this.tasks.delete(item)
      }
    }
  }

  cancel(): Promise<void> {
    if (this.cancelPromise) return this.cancelPromise
    const run = (async () => {
      this.controller.abort(new Error('channel upload tracker cancelled'))
      const pending = [...this.tasks]
      this.tasks.clear()
      if (pending.length > 0) {
        await Promise.allSettled(pending)
      }
      this.controller = new AbortController()
    })()
    this.cancelPromise = run.finally(() => {
      if (this.cancelPromise === run || this.cancelPromise === wrapped) {
        this.cancelPromise = null
      }
    })
    const wrapped = this.cancelPromise
    return wrapped
  }
}

export function attachmentDisplayName(attachment: Record<string, unknown>): string {
  const raw = String(attachment['filename'] ?? attachment['path'] ?? '').trim()
  const base = raw ? path.basename(raw) : ''
  return base || String(attachment['type'] ?? 'attachment')
}

export function resolveOutboundAttachmentPath(rawPath: string, workspaceRoot?: string): string {
  const cleaned = rawPath.trim()
  if (!cleaned) return ''
  if (path.isAbsolute(cleaned)) return cleaned
  if (workspaceRoot?.trim()) return path.resolve(workspaceRoot, cleaned)
  return path.resolve(cleaned)
}

export function rejectionDetails(rejected: ReadonlyArray<readonly [string, string]>): string {
  return rejected.map(([name, error]) => `${name} (${error})`).join('; ')
}

export function safeUploadError(error: unknown): string {
  if (error instanceof AttachmentValidationError && !error.message.includes('://')) {
    return error.message
  }
  if (error instanceof Error) {
    if (
      error.name === 'TimeoutError' ||
      error.name === 'AbortError' ||
      /timeout|timed out/i.test(error.message)
    ) {
      return tr('channel.upload.timed_out')
    }
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' && !error.message.includes('://')) {
      return error.message
    }
    log.warn(tr('channel.upload.failed_type', { error_type: error.name || 'Error' }))
  } else {
    log.warn(tr('channel.upload.failed_type', { error_type: typeof error }))
  }
  return tr('channel.upload.failed')
}

export function formatUploadToolResult(options: {
  participant: string
  textSent: boolean
  started: readonly string[]
  rejected: ReadonlyArray<readonly [string, string]>
  sentKey: string
  failedKey: string
  translate?: (key: string, params?: Record<string, unknown>) => string
}): { isError: boolean; content: string } {
  const { participant, textSent, started, rejected, sentKey, failedKey, translate = tr } = options
  if (!textSent && started.length === 0) {
    const detail = rejectionDetails(rejected) || tr('channel.upload.failed')
    return {
      isError: true,
      content: translate(failedKey, { error: detail }),
    }
  }
  const parts: string[] = []
  if (textSent) {
    parts.push(translate(sentKey, { participant }))
  }
  if (started.length > 0) {
    parts.push(
      tr('tool_result.communicate.upload_started', {
        participant,
        filenames: started.join(', '),
      }),
    )
  }
  if (rejected.length > 0) {
    parts.push(
      tr('tool_result.communicate.upload_rejected', {
        details: rejectionDetails(rejected),
      }),
    )
  }
  return {
    isError: false,
    content: parts.join('\n'),
  }
}

export async function pushUploadStatus(
  onInbound: InboundHandler | null,
  options: {
    channel: string
    participantId: string
    conversationId?: string | null
    notice: string
    label: string
  },
): Promise<void> {
  if (!onInbound) return
  try {
    await onInbound({
      channel: options.channel,
      source: CHANNEL_UPLOAD_SOURCE,
      participant_id: options.participantId,
      conversation_id: options.conversationId ?? null,
      content: tr('channel.upload.status', {
        label: options.label,
        notice: options.notice,
      }),
    })
  } catch (err) {
    const errorType = err instanceof Error ? err.name || 'Error' : typeof err
    log.warn(tr('channel.upload.status_delivery_failed', { error_type: errorType }))
  }
}
