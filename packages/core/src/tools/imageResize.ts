import { spawn } from 'node:child_process'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { tr } from '@coworker/i18n'
import type createSharp from 'sharp'

/** Longest side an image may have before it is scaled down for the model. */
export const DEFAULT_IMAGE_MAX_DIMENSION = 960
/** Above this data-URL size a video is compressed before it is sent. */
export const VIDEO_BASE64_LIMIT = 10 * 1024 * 1024
const FFMPEG_TIMEOUT_MS = 120_000
const VIDEO_SUFFIXES = new Set(['.mp4', '.mov', '.avi', '.webm', '.mkv', '.flv', '.wmv'])

/** The default export of sharp: the image factory with its static helpers. */
type SharpFactory = typeof createSharp

let sharpFactory: SharpFactory | null | undefined

/**
 * sharp is loaded on first use, so a runtime whose platform has no prebuilt
 * binary still starts: images are then passed on unchanged.
 */
async function loadSharp(): Promise<SharpFactory | null> {
  if (sharpFactory !== undefined) return sharpFactory
  try {
    sharpFactory = (await import('sharp')).default
  } catch {
    sharpFactory = null
  }
  return sharpFactory
}

export interface PreparedMedia {
  data: Buffer
  mediaType: string
  /** Localized description of what was changed, empty when nothing was. */
  note: string
}

/** Size of the `data:` URL a Buffer becomes once it is Base64 encoded. */
export function videoDataUrlSize(raw: Buffer, mediaType: string): number {
  return Buffer.byteLength(`data:${mediaType};base64,`, 'utf8') + 4 * Math.ceil(raw.length / 3)
}

/**
 * Scales an image so that its longest side is at most `maxDimension`, like
 * Python's `_resize_image`. JPEG stays JPEG, every other format becomes PNG;
 * EXIF orientation is applied while re-encoding. An image that already fits is
 * returned byte for byte. When the image cannot be decoded, or no image
 * library is available, it is returned unchanged rather than failing the call.
 */
export async function resizeImage(
  raw: Buffer,
  mediaType: string,
  maxDimension = DEFAULT_IMAGE_MAX_DIMENSION,
): Promise<PreparedMedia> {
  const unchanged: PreparedMedia = { data: raw, mediaType, note: '' }
  if (!Number.isFinite(maxDimension) || maxDimension <= 0) return unchanged
  const sharp = await loadSharp()
  if (!sharp) return unchanged

  let width: number
  let height: number
  try {
    const metadata = await sharp(raw).metadata()
    width = metadata.width ?? 0
    height = metadata.height ?? 0
  } catch {
    return unchanged
  }
  const longest = Math.max(width, height)
  if (width <= 0 || height <= 0 || longest <= maxDimension) return unchanged

  const scale = maxDimension / longest
  const newWidth = Math.max(1, Math.trunc(width * scale))
  const newHeight = Math.max(1, Math.trunc(height * scale))
  const jpeg = mediaType === 'image/jpeg'
  try {
    const data = await sharp(raw)
      .rotate()
      .resize(newWidth, newHeight, { kernel: 'lanczos3' })
      .toFormat(jpeg ? 'jpeg' : 'png', jpeg ? { quality: 85 } : { compressionLevel: 6 })
      .toBuffer()
    return {
      data,
      mediaType: jpeg ? 'image/jpeg' : 'image/png',
      note: tr('vision.resized', {
        width,
        height,
        new_width: newWidth,
        new_height: newHeight,
      }),
    }
  } catch {
    return unchanged
  }
}

export interface CompressVideoOptions {
  /** Overrides the `ffmpeg` looked up on PATH. */
  ffmpegPath?: string
  timeoutMs?: number
}

/** Runs ffmpeg, turning the ways it can fail into the localized errors. */
async function runFfmpeg(ffmpeg: string, args: string[], timeoutMs: number): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const proc = spawn(ffmpeg, args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true })
    let stderr = ''
    let timedOut = false
    const timer = setTimeout(() => {
      // Report at once: a process that ignores the kill must not hold the call.
      timedOut = true
      killProcessTree(proc.pid)
      reject(new Error(tr('vision.ffmpeg_timeout')))
    }, timeoutMs)
    timer.unref?.()
    proc.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8')
    })
    proc.on('error', (err) => {
      clearTimeout(timer)
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        reject(new Error(tr('vision.ffmpeg_missing')))
      } else {
        reject(
          new Error(
            tr('vision.ffmpeg_failed', {
              error: err.message || tr('vision.unknown_error'),
            }),
          ),
        )
      }
    })
    proc.on('close', (code) => {
      clearTimeout(timer)
      // After a spawn failure or a timeout 'close' follows late; the promise is settled.
      if (timedOut) return
      if (code === 0) {
        resolve()
      } else {
        reject(
          new Error(
            tr('vision.ffmpeg_failed', { error: stderr.trim() || tr('vision.unknown_error') }),
          ),
        )
      }
    })
  })
}

function killProcessTree(pid: number | undefined): void {
  if (!pid) return
  try {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
      return
    }
    try {
      process.kill(-pid, 'SIGKILL')
    } catch {
      process.kill(pid, 'SIGKILL')
    }
  } catch {
    // the process has already exited
  }
}

/**
 * Re-encodes a video with the system ffmpeg: scaled to at most 1280 pixels
 * wide, H.264, without audio, like Python's `_compress_video`.
 */
export async function compressVideo(
  raw: Buffer,
  originalSuffix: string,
  options: CompressVideoOptions = {},
): Promise<Buffer> {
  const suffix = originalSuffix.toLowerCase()
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'coworker-video-'))
  const input = path.join(dir, `input${VIDEO_SUFFIXES.has(suffix) ? suffix : '.bin'}`)
  const output = path.join(dir, 'compressed.mp4')
  try {
    await fs.writeFile(input, raw)
    await runFfmpeg(
      options.ffmpegPath ?? 'ffmpeg',
      [
        '-loglevel',
        'error',
        '-i',
        input,
        '-vf',
        'scale=min(1280\\,iw):-2',
        '-c:v',
        'libx264',
        '-crf',
        '28',
        '-preset',
        'veryfast',
        '-an',
        '-movflags',
        '+faststart',
        '-y',
        output,
      ],
      options.timeoutMs ?? FFMPEG_TIMEOUT_MS,
    )
    return await fs.readFile(output)
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

/**
 * Compresses a video whose Base64 form reaches the limit, as Python's
 * `_prepare_video` does. The result is rejected when it is still too large.
 */
export async function prepareVideo(
  raw: Buffer,
  mediaType: string,
  filename: string,
  options: CompressVideoOptions = {},
): Promise<PreparedMedia> {
  if (videoDataUrlSize(raw, mediaType) < VIDEO_BASE64_LIMIT) {
    return { data: raw, mediaType, note: '' }
  }
  let compressed = await compressVideo(raw, path.extname(filename), options)
  let compressedMediaType = mediaType
  if (compressed.length >= raw.length) {
    // Compression did not help; keep the original.
    compressed = raw
  } else {
    compressedMediaType = 'video/mp4'
  }
  if (videoDataUrlSize(compressed, compressedMediaType) >= VIDEO_BASE64_LIMIT) {
    throw new Error(tr('vision.compressed_too_large'))
  }
  return {
    data: compressed,
    mediaType: compressedMediaType,
    note: tr('vision.compressed', { before: raw.length, after: compressed.length }),
  }
}
