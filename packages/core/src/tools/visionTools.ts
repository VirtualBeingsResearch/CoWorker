import { existsSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import type { ContentBlock } from '@coworker/contracts'
import { tr } from '@coworker/i18n'
import type { Brain } from '../brain.js'
import type { InboxWatcher } from '../runtime/inboxWatcher.js'
import { getLogger } from '../logger.js'
import {
  DEFAULT_IMAGE_MAX_DIMENSION,
  prepareVideo,
  resizeImage,
  type PreparedMedia,
} from './imageResize.js'
import type { Tool } from './registry.js'

const log = getLogger('core.tools.vision')

const SUPPORTED_IMAGE_MEDIA_TYPES = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp'])

const SUPPORTED_VIDEO_MEDIA_TYPES = new Set([
  'video/mp4',
  'video/quicktime',
  'video/x-msvideo',
  'video/webm',
  'video/x-matroska',
  'video/x-flv',
  'video/x-ms-wmv',
])

const EXT_TO_MEDIA: Record<string, string> = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.avi': 'video/x-msvideo',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.flv': 'video/x-flv',
  '.wmv': 'video/x-ms-wmv',
}

const VIDEO_SOURCE_LIMIT = 100 * 1024 * 1024

function sniffImageMediaType(buf: Buffer): string | null {
  if (
    buf.length >= 8 &&
    buf.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
  ) {
    return 'image/png'
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'image/jpeg'
  }
  if (
    buf.length >= 6 &&
    (buf.subarray(0, 6).toString('ascii') === 'GIF87a' ||
      buf.subarray(0, 6).toString('ascii') === 'GIF89a')
  ) {
    return 'image/gif'
  }
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp'
  }
  return null
}

function detectMediaType(buf: Buffer, source: string, declared = ''): string | null {
  const baseDeclared = (declared.split(';')[0] ?? '').trim().toLowerCase()
  if (
    SUPPORTED_IMAGE_MEDIA_TYPES.has(baseDeclared) ||
    SUPPORTED_VIDEO_MEDIA_TYPES.has(baseDeclared)
  ) {
    return baseDeclared
  }
  let ext: string
  try {
    ext = path.extname(source.startsWith('http') ? new URL(source).pathname : source).toLowerCase()
  } catch {
    ext = path.extname(source).toLowerCase()
  }
  const byExt = EXT_TO_MEDIA[ext]
  if (byExt) return byExt
  return sniffImageMediaType(buf)
}

async function loadMedia(
  mediaPath: string,
  workspaceRoot?: string,
  signal?: AbortSignal,
): Promise<{ raw: Buffer; mediaType: string; filename: string }> {
  let raw: Buffer
  let filename: string
  let declaredType = ''

  if (mediaPath.startsWith('http://') || mediaPath.startsWith('https://')) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new Error('timeout')), 30_000)
    timer.unref?.()
    const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal
    try {
      const res = await fetch(mediaPath, { signal: combined })
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`)
      }
      declaredType = res.headers.get('content-type') ?? ''
      raw = await readBodyLimited(res, {
        limit: looksLikeVideo(declaredType, mediaPath)
          ? VIDEO_SOURCE_LIMIT
          : Number.POSITIVE_INFINITY,
        onLimitExceeded: () => controller.abort(),
      })
    } catch (err) {
      throw new Error(
        tr('vision.download_failed', { error: err instanceof Error ? err.message : String(err) }),
        { cause: err },
      )
    } finally {
      clearTimeout(timer)
    }
    try {
      filename = path.basename(new URL(mediaPath).pathname) || 'media'
    } catch {
      filename = 'media'
    }
  } else {
    const resolved = path.isAbsolute(mediaPath)
      ? mediaPath
      : workspaceRoot
        ? path.resolve(workspaceRoot, mediaPath)
        : path.resolve(mediaPath)
    if (!existsSync(resolved)) {
      throw new Error(tr('vision.file_missing', { path: mediaPath }))
    }
    if (!statSync(resolved).isFile()) {
      throw new Error(tr('vision.not_file', { path: mediaPath }))
    }
    raw = readFileSync(resolved)
    filename = path.basename(resolved)
  }

  const mediaType = detectMediaType(raw, mediaPath, declaredType)
  if (!mediaType) {
    throw new Error(tr('vision.unsupported_media', { filename }))
  }
  if (SUPPORTED_VIDEO_MEDIA_TYPES.has(mediaType) && raw.length > VIDEO_SOURCE_LIMIT) {
    throw new Error(tr('vision.source_too_large_process'))
  }
  return { raw, mediaType, filename }
}

/** Whether a download should be treated as a video, from its headers or its name. */
function looksLikeVideo(declaredType: string, source: string): boolean {
  const base = (declaredType.split(';')[0] ?? '').trim().toLowerCase()
  if (SUPPORTED_VIDEO_MEDIA_TYPES.has(base)) return true
  let ext: string
  try {
    ext = path.extname(source.startsWith('http') ? new URL(source).pathname : source).toLowerCase()
  } catch {
    ext = path.extname(source).toLowerCase()
  }
  return SUPPORTED_VIDEO_MEDIA_TYPES.has(EXT_TO_MEDIA[ext] ?? '')
}

/**
 * Reads a response body while refusing to buffer more than `limit` bytes. A
 * known over-long video is rejected from its Content-Length alone, so a huge
 * file is not downloaded first.
 */
async function readBodyLimited(
  res: Response,
  options: { limit: number; onLimitExceeded: () => void },
): Promise<Buffer> {
  const tooLarge = (): never => {
    options.onLimitExceeded()
    throw new Error(tr('vision.source_too_large_download'))
  }
  const declared = Number(res.headers.get('content-length') ?? '')
  if (Number.isFinite(declared) && declared > options.limit) tooLarge()
  if (!res.body) return Buffer.from(await res.arrayBuffer())
  const reader = res.body.getReader()
  const chunks: Buffer[] = []
  let downloaded = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    downloaded += value.byteLength
    if (downloaded > options.limit) {
      await reader.cancel().catch(() => {})
      tooLarge()
    }
    chunks.push(Buffer.from(value))
  }
  return Buffer.concat(chunks)
}

export interface VisionToolsOptions {
  brain: Brain
  inbox?: InboxWatcher | null
  visionProvider?: string
  visionModel?: string
  allowBlock?: boolean
  workspaceRoot?: string
  /**
   * Longest side an image may have before it is scaled down for the model
   * (Python's `agent.image_max_dimension`). `full_resolution` bypasses it.
   */
  imageMaxDimension?: number
}

/**
 * Vision tools (`view_image` and `visual_analyze`) matching Python
 * `src/coworker/tools/vision_tools.py`.
 */
export function createVisionTools(options: VisionToolsOptions): Tool[] {
  const { brain, inbox, workspaceRoot } = options
  const allowBlock = options.allowBlock ?? false
  const imageMaxDimension = options.imageMaxDimension ?? DEFAULT_IMAGE_MAX_DIMENSION

  const viewImageTool: Tool = {
    visionModelOnly: true,
    definition: {
      name: 'view_image',
      activityKind: 'explore',
      description:
        '加载本地文件路径或 HTTP(S) URL 的图片，直接在对话中查看图片内容。适用于需要主动查看截图、图表、UI 图片等场景。',
      parameters: {
        type: 'object',
        properties: {
          image_path: {
            type: 'string',
            description: '图片的本地文件路径或 HTTP(S) URL',
          },
          full_resolution: {
            type: 'boolean',
            description: '是否使用原始分辨率（默认 false）',
            default: false,
          },
        },
        required: ['image_path'],
      },
    },
    async execute(args, ctx) {
      const imagePath = String(args['image_path'] ?? '').trim()
      if (!imagePath) throw new Error('image_path is required')
      const { raw, mediaType, filename } = await loadMedia(imagePath, workspaceRoot, ctx.signal)
      if (!SUPPORTED_IMAGE_MEDIA_TYPES.has(mediaType)) {
        throw new Error(tr('vision.unsupported_image', { filename }))
      }
      // full_resolution keeps the pixels as they are; otherwise the long side is capped.
      const prepared: PreparedMedia =
        args['full_resolution'] === true
          ? { data: raw, mediaType, note: '' }
          : await resizeImage(raw, mediaType, imageMaxDimension)
      const note = prepared.note ? tr('vision.parenthesized_note', { note: prepared.note }) : ''
      const loaded = tr('vision.image_loaded', { filename, note })
      const content_blocks: ContentBlock[] = [
        {
          type: 'image',
          source: {
            type: 'base64',
            media_type: prepared.mediaType,
            data: prepared.data.toString('base64'),
          },
          _filename: filename,
        },
        { type: 'text', text: loaded },
      ]
      return { content: loaded, content_blocks }
    },
  }

  const visualAnalyzeTool: Tool = {
    textModelOnly: true,
    definition: {
      name: 'visual_analyze',
      activityKind: 'explore',
      description:
        '对图片或视频进行视觉分析和推理。当你收到视觉附件但无法直接查看时使用此工具，支持本地路径和 HTTP(S) URL。',
      parameters: {
        type: 'object',
        properties: {
          media_path: {
            type: 'string',
            description: '图片或视频的本地文件路径或 HTTP(S) URL',
          },
          question: {
            type: 'string',
            description: '关于图片或视频需要分析、识别或推理的具体问题',
          },
        },
        required: ['media_path', 'question'],
      },
    },
    async execute(args, ctx) {
      const mediaPath = String(args['media_path'] ?? '').trim()
      const question = String(args['question'] ?? '').trim()
      if (!mediaPath || !question) {
        throw new Error('media_path and question are required')
      }
      const snap = brain.modelConfigSnapshot()
      const visionProvider = (snap.vision.provider ?? options.visionProvider ?? '').trim()
      const visionModel = (snap.vision.model ?? options.visionModel ?? '').trim()
      if (!visionProvider || !visionModel) {
        throw new Error(tr('vision.config_missing'))
      }
      if (!allowBlock && !inbox) {
        throw new Error(tr('vision.inbox_unready'))
      }

      const { raw, mediaType, filename } = await loadMedia(mediaPath, workspaceRoot, ctx.signal)
      const isVideo = SUPPORTED_VIDEO_MEDIA_TYPES.has(mediaType)
      const kind = tr(isVideo ? 'vision.video' : 'vision.image')

      const runAnalysis = async (): Promise<{ content: string; isError: boolean }> => {
        try {
          // Images are scaled down up front. A video whose Base64 form reaches the
          // limit is compressed with ffmpeg; without it this becomes an analysis
          // failure instead of a crash.
          let prepared: PreparedMedia = { data: raw, mediaType, note: '' }
          try {
            prepared = isVideo
              ? await prepareVideo(raw, mediaType, filename)
              : await resizeImage(raw, mediaType, imageMaxDimension)
          } catch (err) {
            if (isVideo) throw err
            return {
              content: tr('vision.image_read_failed', {
                error: err instanceof Error ? err.message : String(err),
              }),
              isError: true,
            }
          }
          const mediaBlock: ContentBlock = {
            type: isVideo ? 'video' : 'image',
            source: {
              type: 'base64',
              media_type: prepared.mediaType,
              data: prepared.data.toString('base64'),
            },
            _filename: filename,
          }
          const answer = await brain.queryWithVision(
            [
              {
                role: 'user',
                content: [
                  mediaBlock,
                  {
                    type: 'text',
                    text: prepared.note
                      ? tr('vision.preparation_note', { question, kind, note: prepared.note })
                      : question,
                  },
                ],
              },
            ],
            {
              visionProvider,
              visionModel,
              requireVideo: isVideo,
              signal: allowBlock ? ctx.signal : undefined,
              // The usage log names the file the vision model was shown.
              label: filename,
            },
          )
          return {
            content: tr('vision.analysis_result', {
              kind,
              path: mediaPath,
              question,
              answer,
            }),
            isError: false,
          }
        } catch (err) {
          log.error('VisualAnalysisTool task failed:', err)
          return {
            content: tr('vision.analysis_failed', {
              kind,
              path: mediaPath,
              error: err instanceof Error ? err.message : String(err),
            }),
            isError: true,
          }
        }
      }

      if (allowBlock) {
        const res = await runAnalysis()
        if (res.isError) throw new Error(res.content)
        return res.content
      }

      void runAnalysis().then((res) => {
        inbox!.push({
          participant_id: 'system',
          content: res.content,
          source: 'system',
        })
      })
      return tr('vision.analysis_started', { kind })
    },
  }

  return [viewImageTool, visualAnalyzeTool]
}
