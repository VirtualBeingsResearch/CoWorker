/**
 * Sources of self-originated runtime traffic. Message, no-reply, and idle
 * triggers must never fire on these, otherwise a trigger's own wake-up (or any
 * other internal reminder) would immediately satisfy it again.
 */
const SYSTEM_TRIGGER_SOURCES: ReadonlySet<string> = new Set([
  'alarm',
  'task_reminder',
  'progress_reminder',
  'progress_expired',
  'system',
  'compress_memory',
  'memory_compression',
  'web_async',
  'code_job',
  'channel_upload',
])

/** Whether an inbound event was produced by Coworker itself. */
export function isSystemTriggerSource(source: string): boolean {
  return SYSTEM_TRIGGER_SOURCES.has(source)
}
