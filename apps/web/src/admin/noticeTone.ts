import type { NoticeBannerTone } from '@coworker/ui/patterns'

/** Maps the legacy `.notice` kind vocabulary onto the shared banner tones. */
export function noticeTone(kind: string): NoticeBannerTone {
  if (kind === 'error') return 'danger'
  if (kind === 'amber' || kind === 'warning' || kind === 'paused') return 'warning'
  if (kind === 'success') return 'success'
  return 'info'
}
