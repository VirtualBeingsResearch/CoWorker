import { randomBytes } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import type { IncomingAttachment } from '@coworker/core'

export const DEFAULT_INLINE_BASE64_LIMIT_BYTES = 10 * 1024 * 1024

export const ATTACHMENT_EXT_TO_MIME: Record<string, string> = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.pdf': 'application/pdf',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.csv': 'text/csv',
  '.json': 'application/json',
  '.xml': 'text/xml',
  '.html': 'text/html',
  '.zip': 'application/zip',
  '.tar': 'application/x-tar',
  '.gz': 'application/gzip',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.amr': 'audio/amr',
  '.m4a': 'audio/mp4',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.avi': 'video/x-msvideo',
  '.mkv': 'video/x-matroska',
  '.webm': 'video/webm',
}

export const ATTACHMENT_MIME_TO_EXT: Record<string, string> = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'image/bmp': '.bmp',
  'application/pdf': '.pdf',
  'application/msword': '.doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
  'application/vnd.ms-excel': '.xls',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx',
  'application/vnd.ms-powerpoint': '.ppt',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': '.pptx',
  'text/plain': '.txt',
  'text/markdown': '.md',
  'text/csv': '.csv',
  'application/json': '.json',
  'text/xml': '.xml',
  'application/xml': '.xml',
  'text/html': '.html',
  'application/zip': '.zip',
  'application/x-tar': '.tar',
  'application/gzip': '.gz',
  'audio/mpeg': '.mp3',
  'audio/wav': '.wav',
  'audio/ogg': '.ogg',
  'audio/amr': '.amr',
  'audio/mp4': '.m4a',
  'video/mp4': '.mp4',
  'video/quicktime': '.mov',
  'video/x-msvideo': '.avi',
  'video/x-matroska': '.mkv',
  'video/webm': '.webm',
}

function safeDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

/**
 * Extract filename from an HTTP `Content-Disposition` header (`filename*=` RFC 5987 first, then `filename=`).
 */
export function parseContentDispositionFilename(header?: string | null): string | null {
  if (!header || !header.trim()) return null

  const utf8Match = /filename\*\s*=\s*(?:utf-8''|[^']*''\s*)([^;\r\n]+)/i.exec(header)
  if (utf8Match?.[1]) {
    const cleaned = utf8Match[1].trim().replace(/^["']|["']$/g, '')
    const decoded = safeDecodeURIComponent(cleaned).trim()
    if (decoded) return decoded
  }

  const quotedMatch = /filename\s*=\s*"([^"\r\n]+)"/i.exec(header)
  if (quotedMatch?.[1]) {
    const raw = quotedMatch[1].trim()
    const decoded = /%[0-9a-f]{2}/i.test(raw) ? safeDecodeURIComponent(raw) : raw
    if (decoded.trim()) return decoded.trim()
  }

  const unquotedMatch = /filename\s*=\s*([^;\r\n]+)/i.exec(header)
  if (unquotedMatch?.[1]) {
    const raw = unquotedMatch[1]
      .trim()
      .replace(/^['"]|['"]$/g, '')
      .trim()
    const decoded = /%[0-9a-f]{2}/i.test(raw) ? safeDecodeURIComponent(raw) : raw
    if (decoded.trim()) return decoded.trim()
  }

  return null
}

/**
 * Detect common file formats from magic bytes in a Buffer.
 */
export function sniffMediaFromBuffer(buf: Buffer): { mime: string; ext: string } | null {
  if (buf.length >= 5 && buf.subarray(0, 5).toString('ascii') === '%PDF-') {
    return { mime: 'application/pdf', ext: '.pdf' }
  }
  if (
    buf.length >= 8 &&
    buf.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
  ) {
    return { mime: 'image/png', ext: '.png' }
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { mime: 'image/jpeg', ext: '.jpg' }
  }
  if (
    buf.length >= 6 &&
    (buf.subarray(0, 6).toString('ascii') === 'GIF87a' ||
      buf.subarray(0, 6).toString('ascii') === 'GIF89a')
  ) {
    return { mime: 'image/gif', ext: '.gif' }
  }
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return { mime: 'image/webp', ext: '.webp' }
  }
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WAVE'
  ) {
    return { mime: 'audio/wav', ext: '.wav' }
  }
  if (buf.length >= 2 && buf[0] === 0x42 && buf[1] === 0x4d) {
    return { mime: 'image/bmp', ext: '.bmp' }
  }
  if (buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04) {
    const probe = buf.subarray(0, Math.min(buf.length, 64 * 1024))
    if (probe.includes(Buffer.from('word/'))) {
      return {
        mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        ext: '.docx',
      }
    }
    if (probe.includes(Buffer.from('xl/'))) {
      return {
        mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        ext: '.xlsx',
      }
    }
    if (probe.includes(Buffer.from('ppt/'))) {
      return {
        mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
        ext: '.pptx',
      }
    }
    return { mime: 'application/zip', ext: '.zip' }
  }
  if (buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b) {
    return { mime: 'application/gzip', ext: '.gz' }
  }
  if (buf.length >= 12 && buf.subarray(4, 8).toString('ascii') === 'ftyp') {
    const brand = buf.subarray(8, 12).toString('ascii')
    if (brand === 'M4A ' || brand === 'M4B ') {
      return { mime: 'audio/mp4', ext: '.m4a' }
    }
    return { mime: 'video/mp4', ext: '.mp4' }
  }
  if (buf.length >= 4 && buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) {
    return { mime: 'video/webm', ext: '.webm' }
  }
  if (buf.length >= 4 && buf.subarray(0, 4).toString('ascii') === 'OggS') {
    return { mime: 'audio/ogg', ext: '.ogg' }
  }
  if (buf.length >= 5 && buf.subarray(0, 5).toString('ascii') === '#!AMR') {
    return { mime: 'audio/amr', ext: '.amr' }
  }
  if (
    (buf.length >= 3 && buf.subarray(0, 3).toString('ascii') === 'ID3') ||
    (buf.length >= 2 && buf[0] === 0xff && (buf[1] === 0xfb || buf[1] === 0xf3 || buf[1] === 0xf2))
  ) {
    return { mime: 'audio/mpeg', ext: '.mp3' }
  }
  return null
}

/**
 * Clamp a channel-supplied filename to a safe basename inside the attachments directory,
 * preserving Unicode/Chinese characters while removing Windows-illegal characters and path traversal.
 */
export function safeAttachmentFilename(value: string, fallback = 'attachment'): string {
  const leaf = value.split(/[\\/]+/).pop() ?? ''
  const cleaned = leaf
    // eslint-disable-next-line no-control-regex -- control bytes must never reach a filename
    .replace(/[\x00-\x1f]/g, '')
    .replace(/[<>:"/\\|?*]/g, '-')
    .replace(/^[\s.]+|[\s.]+$/g, '')
  return cleaned || fallback
}

function cleanMimeType(raw?: string | null): string {
  if (!raw) return ''
  const base = (raw.split(';')[0] ?? '').trim().toLowerCase()
  if (base === 'application/octet-stream' || base === 'binary/octet-stream') {
    return ''
  }
  return base
}

function normalizeExt(raw?: string | null): string {
  if (!raw) return ''
  const clean = raw.trim().toLowerCase()
  if (!clean) return ''
  return clean.startsWith('.') ? clean : `.${clean}`
}

export function resolveAttachmentMeta(options: {
  buffer: Buffer
  preferredFilename?: string | null
  contentDisposition?: string | null
  contentType?: string | null
  fallbackBasename: string
  fallbackExt?: string | null
  fallbackMime?: string | null
}): { filename: string; mediaType: string } {
  const sniffed = sniffMediaFromBuffer(options.buffer)
  const cleanedMime = cleanMimeType(options.contentType)
  const cleanedFallbackMime = cleanMimeType(options.fallbackMime)
  const normFallbackExt = normalizeExt(options.fallbackExt)

  const headerFilename = parseContentDispositionFilename(options.contentDisposition)
  const pref = options.preferredFilename?.trim() || ''
  const initialExt =
    sniffed?.ext ||
    (cleanedMime ? ATTACHMENT_MIME_TO_EXT[cleanedMime] : undefined) ||
    (cleanedFallbackMime ? ATTACHMENT_MIME_TO_EXT[cleanedFallbackMime] : undefined) ||
    normFallbackExt ||
    '.bin'

  const baseFallbackName = safeAttachmentFilename(options.fallbackBasename, 'attachment')
  const candidate = pref || headerFilename || `${baseFallbackName}${initialExt}`
  let safeName = safeAttachmentFilename(candidate, `${baseFallbackName}${initialExt}`)

  let ext = path.extname(safeName).toLowerCase()
  if (!ext || ext === '.bin') {
    const betterExt =
      sniffed?.ext ||
      (cleanedMime ? ATTACHMENT_MIME_TO_EXT[cleanedMime] : undefined) ||
      (cleanedFallbackMime ? ATTACHMENT_MIME_TO_EXT[cleanedFallbackMime] : undefined) ||
      normFallbackExt
    if (betterExt && betterExt !== '.bin') {
      if (ext === '.bin') {
        safeName = `${safeName.slice(0, -4)}${betterExt}`
      } else {
        safeName = `${safeName}${betterExt}`
      }
      ext = betterExt
    }
  }

  const mediaType =
    ATTACHMENT_EXT_TO_MIME[ext] ??
    sniffed?.mime ??
    cleanedMime ??
    cleanedFallbackMime ??
    options.fallbackMime ??
    'application/octet-stream'

  return { filename: safeName, mediaType }
}

export function saveInboundAttachment(options: {
  dataDir: string
  buffer: Buffer
  filename: string
  mediaType: string
  inlineBase64LimitBytes?: number
}): IncomingAttachment {
  const attachDir = path.join(options.dataDir, 'attachments')
  mkdirSync(attachDir, { recursive: true })
  const safeName = safeAttachmentFilename(options.filename, 'attachment')
  const dest = path.join(attachDir, `${randomBytes(6).toString('hex')}_${safeName}`)
  writeFileSync(dest, options.buffer)
  const limit = options.inlineBase64LimitBytes ?? DEFAULT_INLINE_BASE64_LIMIT_BYTES
  const inline =
    options.buffer.length <= limit &&
    (options.mediaType.startsWith('image/') || options.mediaType === 'application/pdf')
  return {
    filename: safeName,
    media_type: options.mediaType,
    saved_path: dest,
    ...(inline ? { data: options.buffer.toString('base64') } : {}),
  }
}
