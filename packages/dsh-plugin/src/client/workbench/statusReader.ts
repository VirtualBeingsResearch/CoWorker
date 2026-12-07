import type { WorkbenchStatus } from '../../host/workbench/contracts.js'

export function createStatusReader(
  signal: AbortSignal,
  read: (signal: AbortSignal) => Promise<WorkbenchStatus>,
  publish: (status: WorkbenchStatus) => void,
  reportError: (error: unknown) => void,
) {
  let revision = 0
  let reading: Promise<void> | undefined

  return function refresh(fresh = false): Promise<void> {
    if (fresh) revision++
    // Polls can share a read. Manual refreshes and completed mutations require a read
    // that began after the request, including when the old read fails.
    reading ??= Promise.resolve().then(async () => {
      try {
        while (!signal.aborted) {
          const startedAt = revision
          try {
            const status = await read(signal)
            if (signal.aborted) return
            if (startedAt !== revision) continue
            publish(status)
          } catch (error) {
            if (signal.aborted) return
            if (startedAt !== revision) continue
            reportError(error)
          }
          return
        }
      } finally {
        reading = undefined
      }
    })
    return reading
  }
}
