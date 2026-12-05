import * as React from 'react'
import { IconRightUpOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import type { UiMessage } from '../../types.js'
import { Button, DownloadIcon, EmptyState, colors } from '../ui.js'
import type { Translate } from './shared.js'
import { isSafeMediaUrl, previewKind } from './media.js'

function formatBytes(size: number): string {
  if (!Number.isFinite(size) || size <= 0) return ''
  if (size < 1024) return `${Math.trunc(size)} B`
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`
  if (size < 1024 * 1024 * 1024) return `${(size / (1024 * 1024)).toFixed(1)} MB`
  return `${(size / (1024 * 1024 * 1024)).toFixed(1)} GB`
}

/** Image/video/audio/PDF preview with zoom, download, and open actions. */
export function MediaPreviewPanel(props: {
  t: Translate
  message: UiMessage
  attachment: Record<string, unknown>
  url: string
  onClose: () => void
}): React.ReactElement {
  const { t, message, attachment, url } = props
  const mediaType =
    (typeof attachment['media_type'] === 'string' && attachment['media_type']) ||
    (typeof attachment['mediaType'] === 'string' && attachment['mediaType']) ||
    'application/octet-stream'
  const filename =
    (typeof attachment['filename'] === 'string' && attachment['filename']) ||
    (typeof attachment['name'] === 'string' && attachment['name']) ||
    'attachment'
  const size = Number(attachment['size'] ?? 0) || 0
  const kind = previewKind(mediaType)
  const [zoomed, setZoomed] = React.useState(false)
  const [failed, setFailed] = React.useState(false)

  const openExternal = (): void => {
    if (!isSafeMediaUrl(url)) return
    window.open(url, '_blank', 'noopener,noreferrer')
  }

  const download = (): void => {
    if (!isSafeMediaUrl(url)) return
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.download = filename
    anchor.rel = 'noopener noreferrer'
    document.body.appendChild(anchor)
    anchor.click()
    anchor.remove()
  }

  const body = (): React.ReactNode => {
    if (!isSafeMediaUrl(url) || failed) {
      return React.createElement(EmptyState, null, t('chat.previewUnavailable'))
    }
    if (kind === 'image') {
      return React.createElement('img', {
        src: url,
        alt: filename,
        onError: () => setFailed(true),
        onClick: () => setZoomed((value) => !value),
        style: {
          display: 'block',
          width: '100%',
          maxHeight: zoomed ? 'none' : 320,
          objectFit: zoomed ? 'contain' : 'cover',
          borderRadius: 8,
          cursor: 'zoom-in',
          background: 'var(--dsw-alias-bg-layer-1)',
        },
      })
    }
    if (kind === 'video') {
      return React.createElement('video', {
        src: url,
        controls: true,
        preload: 'metadata',
        onError: () => setFailed(true),
        style: { width: '100%', maxHeight: 320, borderRadius: 8, background: '#000' },
      })
    }
    if (kind === 'audio') {
      return React.createElement('audio', {
        src: url,
        controls: true,
        preload: 'metadata',
        onError: () => setFailed(true),
        style: { width: '100%' },
      })
    }
    if (kind === 'pdf') {
      return React.createElement('iframe', {
        src: url,
        title: filename,
        style: {
          width: '100%',
          height: 360,
          border: `0.5px solid ${colors.border}`,
          borderRadius: 8,
          background: '#fff',
        },
      })
    }
    return React.createElement(
      'div',
      { style: { fontSize: 12, color: colors.labelSecondary, lineHeight: 1.6 } },
      t('chat.previewNoInline'),
    )
  }

  return React.createElement(
    'div',
    { style: { display: 'flex', flexDirection: 'column', gap: 10 } },
    body(),
    React.createElement(
      'div',
      { style: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' } },
      mediaType.startsWith('image/')
        ? React.createElement(
            Button,
            { small: true, variant: 'ghost', onClick: () => setZoomed((value) => !value) },
            zoomed ? t('chat.zoomOut') : t('chat.zoomIn'),
          )
        : null,
      React.createElement(
        Button,
        {
          small: true,
          icon: React.createElement(DownloadIcon, { size: 13 }),
          onClick: download,
        },
        t('chat.download'),
      ),
      React.createElement(
        Button,
        {
          small: true,
          variant: 'ghost',
          icon: React.createElement(IconRightUpOutlineRegular, {
            size: 13,
          }),
          onClick: openExternal,
        },
        t('chat.open'),
      ),
    ),
    React.createElement(
      'div',
      {
        style: {
          fontSize: 10,
          color: colors.labelTertiary,
          overflowWrap: 'anywhere',
        },
      },
      [filename, formatBytes(size), mediaType, message.actorName ?? message.actor]
        .filter(Boolean)
        .join(' · '),
    ),
    React.createElement(
      'div',
      { style: { display: 'flex', justifyContent: 'flex-end' } },
      React.createElement(
        Button,
        { small: true, variant: 'ghost', onClick: props.onClose },
        t('common.close'),
      ),
    ),
  )
}
