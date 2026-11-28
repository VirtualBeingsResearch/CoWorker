import { createHash } from 'node:crypto'
import { createReadStream, statSync } from 'node:fs'
import path from 'node:path'
import { Readable } from 'node:stream'

/**
 * HTTP file serving for Desktop update assets, matching what Python gets from
 * Starlette's `FileResponse`: a content type guessed from the file name, a
 * strong `ETag`, `Last-Modified`, and single-range `Range` support with
 * `If-Range` (206 partial content, 416 for an unsatisfiable range).
 */

const ASSET_MEDIA_TYPES: Record<string, string> = {
  '.exe': 'application/vnd.microsoft.portable-executable',
  '.msi': 'application/x-msdownload',
  '.dmg': 'application/x-apple-diskimage',
  '.pkg': 'application/x-xar',
  '.gz': 'application/gzip',
  '.tgz': 'application/gzip',
  '.zip': 'application/zip',
  '.tar': 'application/x-tar',
  '.deb': 'application/vnd.debian.binary-package',
  '.rpm': 'application/x-rpm',
  '.appimage': 'application/vnd.appimage',
  '.json': 'application/json',
  '.txt': 'text/plain',
  '.sig': 'text/plain',
}

/**
 * Media type of a downloaded asset. Like `mimetypes.guess_type`, the lookup is
 * case-insensitive; an unknown suffix is served as plain text, which is also
 * what `FileResponse` falls back to.
 */
export function desktopAssetMediaType(filename: string): string {
  const ext = path.extname(filename).toLowerCase()
  return ASSET_MEDIA_TYPES[ext] ?? 'text/plain'
}

export type ByteRangeResult =
  | { kind: 'range'; start: number; end: number }
  | { kind: 'unsatisfiable' }
  /** The header is not a single `bytes` range; RFC 7233 lets the server send the whole file. */
  | { kind: 'ignore' }

/**
 * Resolve a `Range` header against a file of `size` bytes. A single `bytes`
 * range is honoured: open-ended (`500-`), suffix (`-500`), and end offsets past
 * the end of the file are clamped to it. A range that starts at or beyond the
 * end of the file, or a malformed byte range, is unsatisfiable.
 */
export function parseByteRange(rangeHeader: string, size: number): ByteRangeResult {
  const match = /^bytes=(.*)$/is.exec(rangeHeader.trim())
  if (!match) return { kind: 'ignore' }
  const parts = match[1]!.split(',').map((part) => part.trim())
  if (parts.length !== 1) return { kind: 'ignore' }
  const spec = /^(\d*)-(\d*)$/.exec(parts[0]!)
  if (!spec) return { kind: 'unsatisfiable' }
  const startRaw = spec[1] ?? ''
  const endRaw = spec[2] ?? ''
  if (startRaw === '' && endRaw === '') return { kind: 'unsatisfiable' }
  if (size <= 0) return { kind: 'unsatisfiable' }
  if (startRaw === '') {
    // A suffix range longer than the file asks for the whole file.
    const suffixLength = Number(endRaw)
    if (suffixLength <= 0) return { kind: 'unsatisfiable' }
    return { kind: 'range', start: Math.max(0, size - suffixLength), end: size - 1 }
  }
  const start = Number(startRaw)
  if (!Number.isSafeInteger(start) || start >= size) return { kind: 'unsatisfiable' }
  const end = endRaw === '' ? size - 1 : Math.min(Number(endRaw), size - 1)
  if (!Number.isSafeInteger(end) || start > end) return { kind: 'unsatisfiable' }
  return { kind: 'range', start, end }
}

export interface AssetFileRequest {
  filePath: string
  range?: string | null
  ifRange?: string | null
  /** Serve the headers of the full file without a body. */
  head?: boolean
}

/** Build the response for one asset file, honouring `Range` / `If-Range`. */
export function buildAssetFileResponse(request: AssetFileRequest): Response {
  const stats = statSync(request.filePath)
  const size = stats.size
  // A strong validator: it changes whenever the file's content or time changes.
  const etag = `"${createHash('md5').update(`${stats.mtimeMs}-${size}`).digest('hex')}"`
  const lastModified = new Date(Math.floor(stats.mtimeMs)).toUTCString()
  const headers: Record<string, string> = {
    'content-type': desktopAssetMediaType(request.filePath),
    'last-modified': lastModified,
    etag,
    // Browsers must not reinterpret an installer or signature as something else.
    'x-content-type-options': 'nosniff',
    'accept-ranges': 'bytes',
  }
  const rangeHeader = request.range?.trim() ?? ''
  // `If-Range` only lets the range apply when it still names this version of the file.
  const rangeApplies =
    rangeHeader !== '' &&
    (request.ifRange === null ||
      request.ifRange === undefined ||
      request.ifRange === etag ||
      request.ifRange === lastModified)

  if (rangeApplies) {
    const range = parseByteRange(rangeHeader, size)
    if (range.kind === 'unsatisfiable') {
      return new Response(null, {
        status: 416,
        headers: { ...headers, 'content-range': `bytes */${size}`, 'content-length': '0' },
      })
    }
    if (range.kind === 'range') {
      const rangeHeaders: Record<string, string> = {
        ...headers,
        'content-range': `bytes ${range.start}-${range.end}/${size}`,
        'content-length': String(range.end - range.start + 1),
      }
      if (request.head) return new Response(null, { status: 206, headers: rangeHeaders })
      const partial = createReadStream(request.filePath, { start: range.start, end: range.end })
      return new Response(Readable.toWeb(partial) as ReadableStream, {
        status: 206,
        headers: rangeHeaders,
      })
    }
  }

  const fullHeaders: Record<string, string> = { ...headers, 'content-length': String(size) }
  if (request.head) return new Response(null, { status: 200, headers: fullHeaders })
  return new Response(Readable.toWeb(createReadStream(request.filePath)) as ReadableStream, {
    status: 200,
    headers: fullHeaders,
  })
}
