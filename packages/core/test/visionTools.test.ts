import { EventEmitter } from 'node:events'
import * as childProcess from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import sharp from 'sharp'
import { tr } from '@coworker/i18n'
import { trBrowser } from '../../../plugins/tool-browser/src/i18n.js'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  Brain,
  configureLogging,
  createVisionTools,
  resetLogging,
  ToolRegistry,
  type Tool,
} from '../src/index.js'
import {
  BrowserSessionStore,
  createBrowserTools,
  type BrowserDriver,
  type BrowserPage,
} from '../../../plugins/tool-browser/src/index.js'
import {
  compressVideo,
  DEFAULT_IMAGE_MAX_DIMENSION,
  prepareVideo,
  resizeImage,
  VIDEO_BASE64_LIMIT,
} from '../src/tools/imageResize.js'

// ffmpeg is reached through spawn; each test decides what the process does.
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof childProcess>()
  return { ...actual, spawn: vi.fn(actual.spawn) }
})

const spawnMock = vi.mocked(childProcess.spawn)
/** The real spawn, put back after every test so nothing leaks between them. */
const realSpawn = spawnMock.getMockImplementation()!
const dirs: string[] = []

function tempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'coworker-vision-tools-'))
  dirs.push(dir)
  return dir
}

type Invoke = (
  name: string,
  args: Record<string, unknown>,
) => Promise<{
  content: string
  is_error: boolean
  content_blocks?: Array<Record<string, unknown>>
}>

/** Registers tools and returns an `invoke` that never throws, like the agent loop sees. */
function invoking(...tools: Tool[]): Invoke {
  const registry = new ToolRegistry()
  for (const tool of tools) registry.register(tool)
  return async (name, args) => {
    const result = await registry.invoke('tc', name, args)
    return {
      content: result.content,
      is_error: result.is_error,
      content_blocks: result.content_blocks as Array<Record<string, unknown>> | undefined,
    }
  }
}

type ImageBlock = { type: string; source: { media_type: string; data: string } }

function imageBlock(out: { content_blocks?: Array<Record<string, unknown>> }): ImageBlock {
  const block = out.content_blocks?.find((b) => b['type'] === 'image' || b['type'] === 'video')
  if (!block) throw new Error('no media block in the tool result')
  return block as unknown as ImageBlock
}

function shape(block: ImageBlock): Promise<{ width?: number; height?: number; format?: string }> {
  return sharp(Buffer.from(block.source.data, 'base64')).metadata()
}

/** A solid image of the given size. */
async function makeImage(
  width: number,
  height: number,
  format: 'png' | 'jpeg' | 'gif' = 'png',
): Promise<Buffer> {
  return sharp({
    create: { width, height, channels: 3, background: { r: 40, g: 110, b: 190 } },
  })
    [format]()
    .toBuffer()
}

/**
 * A stand-in for the ffmpeg process. It deliberately has no pid, so nothing a
 * test does can ever signal a real process. `script` receives the process and
 * the arguments it was started with.
 */
function ffmpegThat(script: (proc: EventEmitter, args: string[]) => void): void {
  spawnMock.mockImplementationOnce((() => {
    const proc = new EventEmitter()
    const stderr = new EventEmitter()
    const args: string[] = []
    setImmediate(() => script(proc, args))
    return Object.assign(proc, { stderr })
  }) as unknown as typeof childProcess.spawn)
}

/**
 * A stand-in ffmpeg that exits with `code`, after writing `output` to the file
 * named by its last argument and `stderrText` to its error stream.
 */
function ffmpegResult(output: Buffer | null, code = 0, stderrText = ''): void {
  spawnMock.mockImplementationOnce(((command: unknown, args: string[]) => {
    const proc = new EventEmitter()
    const stderr = new EventEmitter()
    setImmediate(() => {
      if (output) writeFileSync(args.at(-1)!, output)
      if (stderrText) stderr.emit('data', Buffer.from(stderrText))
      proc.emit('close', code)
    })
    return Object.assign(proc, { stderr })
  }) as unknown as typeof childProcess.spawn)
}

afterEach(() => {
  spawnMock.mockReset()
  spawnMock.mockImplementation(realSpawn)
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  while (dirs.length > 0) {
    const dir = dirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

/** A brain with a configured vision model whose vision calls are stubbed. */
function visionBrain(): Brain {
  const brain = new Brain('mock', 'm1')
  brain.updateModelConfig({ vision: { provider: 'mock', model: 'm1' } })
  vi.spyOn(brain, 'queryWithVision').mockResolvedValue('a calm landscape')
  return brain
}

/** Vision tools in blocking mode: the result, or the failure, comes back directly. */
function blockingVision(workspaceRoot: string, brain: Brain, imageMaxDimension?: number) {
  const tools = createVisionTools({ brain, workspaceRoot, allowBlock: true, imageMaxDimension })
  return {
    invoke: invoking(...tools),
    seen: vi.mocked(brain.queryWithVision),
  }
}

describe('resizeImage scales the long side down to the limit (T5)', () => {
  it('scales large images, keeping JPEG as JPEG and turning everything else into PNG', async () => {
    const bigPng = await makeImage(2000, 1000)
    const resized = await resizeImage(bigPng, 'image/png')
    expect(resized.note).toBe(
      tr('vision.resized', { width: 2000, height: 1000, new_width: 960, new_height: 480 }),
    )
    expect(await sharp(resized.data).metadata()).toMatchObject({
      width: 960,
      height: 480,
      format: 'png',
    })
    expect(resized.data.length).toBeLessThan(bigPng.length)

    const jpeg = await resizeImage(await makeImage(2000, 1000, 'jpeg'), 'image/jpeg')
    expect(jpeg.mediaType).toBe('image/jpeg')
    expect(await sharp(jpeg.data).metadata()).toMatchObject({
      width: 960,
      height: 480,
      format: 'jpeg',
    })

    const gif = await resizeImage(await makeImage(1200, 300, 'gif'), 'image/gif')
    expect(gif.mediaType).toBe('image/png')
    expect(await sharp(gif.data).metadata()).toMatchObject({
      width: 960,
      height: 240,
      format: 'png',
    })

    // The long side decides, so a portrait image is scaled by its height.
    const portrait = await resizeImage(await makeImage(800, 2000), 'image/png')
    expect(await sharp(portrait.data).metadata()).toMatchObject({ width: 384, height: 960 })
  })

  it('returns an image that already fits byte for byte, without a note', async () => {
    const small = await makeImage(640, 480)
    const exact = await makeImage(960, 960)
    expect(await resizeImage(small, 'image/png')).toEqual({
      data: small,
      mediaType: 'image/png',
      note: '',
    })
    expect((await resizeImage(exact, 'image/png')).data.equals(exact)).toBe(true)
  })

  it('honours a custom limit and disables scaling for a useless one', async () => {
    const medium = await makeImage(1200, 600)
    expect(
      await sharp((await resizeImage(medium, 'image/png', 300)).data).metadata(),
    ).toMatchObject({
      width: 300,
      height: 150,
    })
    expect((await resizeImage(medium, 'image/png', 0)).data.equals(medium)).toBe(true)
    expect((await resizeImage(medium, 'image/png', Number.NaN)).data.equals(medium)).toBe(true)
  })

  it('passes an image it cannot decode on unchanged', async () => {
    const junk = Buffer.from('not really an image')
    expect(await resizeImage(junk, 'image/png')).toEqual({
      data: junk,
      mediaType: 'image/png',
      note: '',
    })
  })

  it('passes images on unchanged when no image library can be loaded', async () => {
    const bigPng = await makeImage(2000, 1000)
    vi.doMock('sharp', () => {
      throw new Error('no prebuilt binary for this platform')
    })
    vi.resetModules()
    try {
      const fresh = await import('../src/tools/imageResize.js')
      expect(await fresh.resizeImage(bigPng, 'image/png')).toEqual({
        data: bigPng,
        mediaType: 'image/png',
        note: '',
      })
    } finally {
      vi.doUnmock('sharp')
      vi.resetModules()
    }
  })
})

describe('view_image downscales unless full_resolution is set (T5)', () => {
  it('scales a large image and says so in the caption', async () => {
    const root = tempDir()
    writeFileSync(path.join(root, 'wide.png'), await makeImage(2000, 1000))
    const { invoke } = blockingVision(root, visionBrain())

    const out = await invoke('view_image', { image_path: 'wide.png' })
    expect(out.is_error).toBe(false)
    expect(await shape(imageBlock(out))).toMatchObject({ width: 960, height: 480 })
    expect(out.content).toBe(
      tr('vision.image_loaded', {
        filename: 'wide.png',
        note: tr('vision.parenthesized_note', {
          note: tr('vision.resized', {
            width: 2000,
            height: 1000,
            new_width: 960,
            new_height: 480,
          }),
        }),
      }),
    )
  })

  it('keeps every pixel with full_resolution and honours imageMaxDimension', async () => {
    const root = tempDir()
    const original = await makeImage(2000, 1000)
    writeFileSync(path.join(root, 'wide.png'), original)
    const { invoke } = blockingVision(root, visionBrain(), 480)

    const full = await invoke('view_image', { image_path: 'wide.png', full_resolution: true })
    expect(Buffer.from(imageBlock(full).source.data, 'base64').equals(original)).toBe(true)
    expect(full.content).toBe(tr('vision.image_loaded', { filename: 'wide.png', note: '' }))

    const scaled = await invoke('view_image', { image_path: 'wide.png' })
    expect(await shape(imageBlock(scaled))).toMatchObject({ width: 480, height: 240 })
    expect(DEFAULT_IMAGE_MAX_DIMENSION).toBe(960)
  })

  it('leaves a small image untouched and still rejects files that are not media', async () => {
    const root = tempDir()
    const small = await makeImage(320, 200, 'jpeg')
    writeFileSync(path.join(root, 'small.jpg'), small)
    writeFileSync(path.join(root, 'notes.txt'), 'not an image', 'utf8')
    const { invoke } = blockingVision(root, visionBrain())

    const out = await invoke('view_image', { image_path: 'small.jpg' })
    const block = imageBlock(out)
    expect(Buffer.from(block.source.data, 'base64').equals(small)).toBe(true)
    expect(block.source.media_type).toBe('image/jpeg')

    const bad = await invoke('view_image', { image_path: 'notes.txt' })
    expect(bad.is_error).toBe(true)
    // A .txt file is not a media type at all, so it is refused before the image check.
    expect(bad.content).toContain(tr('vision.unsupported_media', { filename: 'notes.txt' }))
  })
})

describe('visual_analyze prepares the media before asking the vision model (T5)', () => {
  it('scales images and tells the model what was changed', async () => {
    const root = tempDir()
    writeFileSync(path.join(root, 'photo.png'), await makeImage(3000, 1500))
    const { invoke, seen } = blockingVision(root, visionBrain())

    const out = await invoke('visual_analyze', {
      media_path: 'photo.png',
      question: 'What is in it?',
    })
    expect(out.is_error).toBe(false)
    expect(out.content).toContain('a calm landscape')

    const [messages, callOptions] = seen.mock.calls[0]!
    const content = messages[0]!.content as unknown as Array<Record<string, unknown>>
    const image = content[0] as unknown as ImageBlock
    expect(image).toMatchObject({ type: 'image', _filename: 'photo.png' })
    expect(await shape(image)).toMatchObject({ width: 960, height: 480 })
    expect(content[1]).toEqual({
      type: 'text',
      text: tr('vision.preparation_note', {
        question: 'What is in it?',
        kind: tr('vision.image'),
        note: tr('vision.resized', {
          width: 3000,
          height: 1500,
          new_width: 960,
          new_height: 480,
        }),
      }),
    })
    // The usage log entry of the call names the file (Python `usage_context={"label": ...}`).
    expect(callOptions).toMatchObject({ requireVideo: false, label: 'photo.png' })
  })

  it('sends a small image with the plain question when nothing had to change', async () => {
    const root = tempDir()
    const small = await makeImage(200, 100)
    writeFileSync(path.join(root, 'icon.png'), small)
    const { invoke, seen } = blockingVision(root, visionBrain())

    const out = await invoke('visual_analyze', { media_path: 'icon.png', question: 'Describe it' })
    expect(out.is_error).toBe(false)
    const content = seen.mock.calls[0]![0][0]!.content as unknown as Array<Record<string, unknown>>
    const image = content[0] as unknown as ImageBlock
    expect(Buffer.from(image.source.data, 'base64').equals(small)).toBe(true)
    expect(content[1]).toEqual({ type: 'text', text: 'Describe it' })
  })

  it('sends a video under the size limit as it is, without calling ffmpeg', async () => {
    const root = tempDir()
    const clip = Buffer.alloc(1024 * 1024, 1)
    writeFileSync(path.join(root, 'clip.mp4'), clip)
    const { invoke, seen } = blockingVision(root, visionBrain())

    const out = await invoke('visual_analyze', { media_path: 'clip.mp4', question: 'What moves?' })
    expect(out.is_error).toBe(false)
    const content = seen.mock.calls[0]![0][0]!.content as unknown as Array<Record<string, unknown>>
    const video = content[0] as unknown as ImageBlock
    expect(video.type).toBe('video')
    expect(Buffer.from(video.source.data, 'base64').equals(clip)).toBe(true)
    expect(content[1]).toEqual({ type: 'text', text: 'What moves?' })
    expect(seen.mock.calls[0]![1]).toMatchObject({ requireVideo: true })
    expect(spawnMock).not.toHaveBeenCalled()
  })
})

describe('an oversized video is compressed with ffmpeg (T5)', () => {
  /** 8 MiB of video: over the limit once Base64 has inflated it by 4/3. */
  const bigClip = Buffer.alloc(8 * 1024 * 1024, 7)
  const setup = () => {
    const root = tempDir()
    writeFileSync(path.join(root, 'big.mov'), bigClip)
    return blockingVision(root, visionBrain())
  }
  const analysisFailure = (error: string): string =>
    tr('vision.analysis_failed', { kind: tr('vision.video'), path: 'big.mov', error })

  it('compresses, switches the media type to mp4 and announces it in the prompt', async () => {
    const smaller = Buffer.alloc(1024 * 1024, 9)
    expect(
      Buffer.byteLength('data:video/quicktime;base64,', 'utf8') + 4 * Math.ceil(bigClip.length / 3),
    ).toBeGreaterThanOrEqual(VIDEO_BASE64_LIMIT)
    ffmpegResult(smaller)
    const { invoke, seen } = setup()

    const out = await invoke('visual_analyze', { media_path: 'big.mov', question: 'Summarize' })
    expect(out.is_error).toBe(false)

    const content = seen.mock.calls[0]![0][0]!.content as unknown as Array<Record<string, unknown>>
    const video = content[0] as unknown as ImageBlock
    expect(video.type).toBe('video')
    expect(video.source.media_type).toBe('video/mp4')
    expect(Buffer.from(video.source.data, 'base64').equals(smaller)).toBe(true)
    expect(content[1]).toEqual({
      type: 'text',
      text: tr('vision.preparation_note', {
        question: 'Summarize',
        kind: tr('vision.video'),
        note: tr('vision.compressed', { before: bigClip.length, after: smaller.length }),
      }),
    })

    // ffmpeg is asked for a narrow-enough H.264 file without audio ...
    const [command, argv] = spawnMock.mock.calls.at(-1)! as unknown as [string, string[]]
    expect(command).toBe('ffmpeg')
    expect(argv).toEqual(
      expect.arrayContaining(['-c:v', 'libx264', '-crf', '28', '-preset', 'veryfast', '-an', '-y']),
    )
    expect(argv).toContain('scale=min(1280\\,iw):-2')
    // ... from a temporary copy that keeps the real suffix and is removed afterwards.
    const input = argv.find((arg) => /input\.[a-z0-9]+$/.test(arg))!
    expect(input.endsWith('input.mov')).toBe(true)
    expect(existsSync(path.dirname(input))).toBe(false)
  })

  it('fails with a clear message when ffmpeg is not installed', async () => {
    ffmpegThat((proc) => {
      proc.emit('error', Object.assign(new Error('spawn ffmpeg ENOENT'), { code: 'ENOENT' }))
    })
    const { invoke } = setup()

    const out = await invoke('visual_analyze', { media_path: 'big.mov', question: 'Summarize' })
    expect(out.is_error).toBe(true)
    expect(out.content).toContain(analysisFailure(tr('vision.ffmpeg_missing')))
  })

  it('reports the failed analysis as an error with its cause', async () => {
    ffmpegThat((proc) => {
      proc.emit('error', Object.assign(new Error('spawn ffmpeg ENOENT'), { code: 'ENOENT' }))
    })
    const { invoke } = setup()
    const lines: string[] = []
    configureLogging({
      consoleLevel: 'info',
      colorize: false,
      writeConsole: (line) => lines.push(line),
    })

    try {
      await invoke('visual_analyze', { media_path: 'big.mov', question: 'Summarize' })
    } finally {
      resetLogging()
    }
    expect(lines).toHaveLength(2)
    expect(lines[0]).toMatch(/ERROR +\| \[core\.tools\.vision\] VisualAnalysisTool task failed: /)
    expect(lines[0]).toContain(tr('vision.ffmpeg_missing'))
    // The registry then reports the same call as an error result handed to the model.
    expect(lines[1]).toMatch(/WARNING +\| \[core\.tools\.registry\] Tool 'visual_analyze' raised:/)
  })

  it('reports what ffmpeg said when it fails', async () => {
    ffmpegResult(null, 1, 'Invalid data found when processing input')
    const { invoke } = setup()

    const out = await invoke('visual_analyze', { media_path: 'big.mov', question: 'q' })
    expect(out.is_error).toBe(true)
    expect(out.content).toContain(
      analysisFailure(
        tr('vision.ffmpeg_failed', { error: 'Invalid data found when processing input' }),
      ),
    )
  })

  it('gives up when the compressed video is not smaller than the original', async () => {
    // Compression that does not shrink the file keeps the original, which is too large.
    ffmpegResult(Buffer.alloc(bigClip.length + 1, 3))
    const { invoke } = setup()

    const out = await invoke('visual_analyze', { media_path: 'big.mov', question: 'q' })
    expect(out.is_error).toBe(true)
    expect(out.content).toContain(analysisFailure(tr('vision.compressed_too_large')))
  })

  it('kills ffmpeg when it does not finish in time', async () => {
    // A process that never exits.
    ffmpegThat(() => {})

    await expect(compressVideo(Buffer.from('video'), '.mp4', { timeoutMs: 60 })).rejects.toThrow(
      tr('vision.ffmpeg_timeout'),
    )
  })
})

describe('prepareVideo and compressVideo (T5)', () => {
  it('leaves a video under the limit alone', async () => {
    const small = Buffer.alloc(100, 1)
    expect(await prepareVideo(small, 'video/mp4', 'a.mp4')).toEqual({
      data: small,
      mediaType: 'video/mp4',
      note: '',
    })
    expect(spawnMock).not.toHaveBeenCalled()
  })

  it('runs the configured ffmpeg binary and returns what it wrote', async () => {
    const output = Buffer.alloc(10, 2)
    ffmpegResult(output)

    expect(
      await compressVideo(Buffer.from('video'), '.webm', { ffmpegPath: '/opt/ffmpeg/bin/ffmpeg' }),
    ).toEqual(output)
    expect(spawnMock.mock.calls.at(-1)).toEqual([
      '/opt/ffmpeg/bin/ffmpeg',
      expect.arrayContaining([
        expect.stringMatching(/input\.webm$/),
        expect.stringMatching(/compressed\.mp4$/),
      ]),
      expect.objectContaining({ windowsHide: true }),
    ])
  })

  it('stores an unknown suffix under a generic one so ffmpeg is not misled', async () => {
    ffmpegResult(Buffer.from('out'))

    expect(await compressVideo(Buffer.from('video'), '.weird')).toEqual(Buffer.from('out'))
    expect(spawnMock.mock.calls.at(-1)![1]).toEqual(
      expect.arrayContaining([expect.stringMatching(/input\.bin$/)]),
    )
  })
})

describe('downloading a video stops at the source size limit (T5)', () => {
  const LIMIT = 100 * 1024 * 1024
  /** Installs a stand-in for the global fetch and returns the vision tools' invoke. */
  const stubFetch = (
    impl: (url: string | URL | Request, init?: RequestInit) => Promise<Response>,
  ): Invoke => {
    vi.stubGlobal('fetch', vi.fn(impl))
    return blockingVision(tempDir(), visionBrain()).invoke
  }
  const videoUrl = 'https://cdn.test/movie.mp4'

  it('refuses an oversized video from its Content-Length without reading the body', async () => {
    let pulls = 0
    let signal: AbortSignal | null | undefined
    const invoke = stubFetch(async (_url, init) => {
      signal = init?.signal
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          pulls += 1
          controller.enqueue(new Uint8Array(16))
        },
      })
      return new Response(body, {
        status: 200,
        headers: { 'content-type': 'video/mp4', 'content-length': String(LIMIT + 1) },
      })
    })

    const out = await invoke('visual_analyze', { media_path: videoUrl, question: 'q' })
    expect(out.is_error).toBe(true)
    expect(out.content).toContain(
      tr('vision.download_failed', {
        error: tr('vision.source_too_large_download'),
      }),
    )
    // A new stream pulls once on its own; nothing was read beyond that, and the
    // request was abandoned.
    expect(pulls).toBe(1)
    expect(signal?.aborted).toBe(true)
  })

  it('stops reading a streamed video once it passes the limit', async () => {
    // The same 60 MiB view is yielded twice, so the stream is cheap to build.
    const chunk = new Uint8Array(60 * 1024 * 1024)
    let pulls = 0
    const invoke = stubFetch(async () => {
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          pulls += 1
          if (pulls <= 2) controller.enqueue(chunk)
          else controller.close()
        },
      })
      return new Response(body, { status: 200, headers: { 'content-type': 'video/mp4' } })
    })

    const out = await invoke('visual_analyze', { media_path: videoUrl, question: 'q' })
    expect(out.is_error).toBe(true)
    expect(out.content).toContain(tr('vision.source_too_large_download'))
    // Reading stops right after the second chunk; at most one was prefetched.
    expect(pulls).toBeLessThanOrEqual(3)
  })

  it('still accepts a large image and a video that fits', async () => {
    const png = await makeImage(1200, 1200)
    const clip = Buffer.alloc(1024, 3)
    const invoke = stubFetch(async () => {
      const isImage = String(vi.mocked(fetch).mock.calls.at(-1)![0]).endsWith('.png')
      return new Response(
        (isImage ? png : clip) as unknown as ConstructorParameters<typeof Response>[0],
        {
          status: 200,
          headers: { 'content-type': isImage ? 'image/png' : 'video/mp4' },
        },
      )
    })

    const shot = await invoke('view_image', { image_path: 'https://cdn.test/shot.png' })
    expect(shot.is_error).toBe(false)
    expect(await shape(imageBlock(shot))).toMatchObject({ width: 960, height: 960 })

    const video = await invoke('visual_analyze', {
      media_path: 'https://cdn.test/clip.mp4',
      question: 'q',
    })
    expect(video.is_error).toBe(false)
  })
})

describe('browser_view scales screenshots like view_image (T16)', () => {
  function browserWith(screenshot: Buffer, imageMaxDimension?: number) {
    const page = {
      get url() {
        return 'https://example.com/page'
      },
      async goto() {},
      async title() {
        return 'Example'
      },
      async screenshot() {
        return screenshot
      },
      locator: () => {
        throw new Error('not used by these tests')
      },
      async evaluate() {
        return null
      },
      async innerText() {
        return ''
      },
      async content() {
        return '<html></html>'
      },
    } as unknown as BrowserPage
    const driver: BrowserDriver = {
      async launch() {
        return {
          async newContext() {
            return { pages: [page], newPage: async () => page, close: async () => {} }
          },
          async close() {},
        }
      },
    }
    const store = new BrowserSessionStore({ screenshotsDir: path.join(tempDir(), 'shots'), driver })
    const tools = createBrowserTools(store, { imageMaxDimension })
    return {
      store,
      invoke: invoking(...tools),
      async sessionId(): Promise<string> {
        const opened = await invoking(tools[0]!)('browser_open', { url: 'https://example.com' })
        return /session_id=([0-9a-f]+)/.exec(opened.content)![1]!
      },
    }
  }

  it('scales a large screenshot and keeps every pixel with full_resolution', async () => {
    const screenshot = await makeImage(2560, 1440)
    const browser = browserWith(screenshot)
    try {
      const sessionId = await browser.sessionId()

      const scaled = await browser.invoke('browser_view', { session_id: sessionId })
      expect(scaled.is_error).toBe(false)
      expect(await shape(imageBlock(scaled))).toMatchObject({ width: 960, height: 540 })
      expect(scaled.content).toBe(
        trBrowser('tool_result.browser.view', {
          id: sessionId,
          url: 'https://example.com/page',
          note: tr('vision.parenthesized_note', {
            note: tr('vision.resized', {
              width: 2560,
              height: 1440,
              new_width: 960,
              new_height: 540,
            }),
          }),
        }),
      )

      const full = await browser.invoke('browser_view', {
        session_id: sessionId,
        full_resolution: true,
      })
      const block = imageBlock(full)
      expect(block.source.media_type).toBe('image/png')
      expect(Buffer.from(block.source.data, 'base64').equals(screenshot)).toBe(true)
      expect(full.content).toBe(
        trBrowser('tool_result.browser.view', {
          id: sessionId,
          url: 'https://example.com/page',
          note: '',
        }),
      )
    } finally {
      await browser.store.stop()
    }
  })

  it('honours a smaller imageMaxDimension and leaves small screenshots alone', async () => {
    const narrow = browserWith(await makeImage(1280, 720), 640)
    try {
      const sessionId = await narrow.sessionId()
      const out = await narrow.invoke('browser_view', { session_id: sessionId })
      expect(await shape(imageBlock(out))).toMatchObject({ width: 640, height: 360 })
    } finally {
      await narrow.store.stop()
    }

    const small = await makeImage(400, 300)
    const tiny = browserWith(small)
    try {
      const sessionId = await tiny.sessionId()
      const out = await tiny.invoke('browser_view', { session_id: sessionId })
      expect(Buffer.from(imageBlock(out).source.data, 'base64').equals(small)).toBe(true)
    } finally {
      await tiny.store.stop()
    }
  })
})
