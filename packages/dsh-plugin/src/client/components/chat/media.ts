export type PreviewKind = 'image' | 'video' | 'audio' | 'pdf' | 'file'

/** Inline preview capability for one media type. */
export function previewKind(mediaType: string): PreviewKind {
  const value = mediaType.toLowerCase()
  if (value.startsWith('image/')) return 'image'
  if (value.startsWith('video/')) return 'video'
  if (value.startsWith('audio/')) return 'audio'
  if (value.includes('pdf')) return 'pdf'
  return 'file'
}

/**
 * Allow only schemes that cannot execute script in the Host origin.
 * Host media paths, data images, PDFs, and blob URLs are also accepted.
 */
export function isSafeMediaUrl(url: string): boolean {
  return (
    /^https?:\/\//i.test(url) ||
    url.startsWith('/coworker/') ||
    url.startsWith('data:image/') ||
    url.startsWith('data:application/pdf') ||
    url.startsWith('blob:')
  )
}
