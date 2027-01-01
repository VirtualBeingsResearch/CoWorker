import { randomBytes } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import path from 'node:path'
import type { ContentBlock } from '@coworker/contracts'
import { currentLocale, tr } from '@coworker/i18n'
import { localizeBrowserTool, trBrowser } from './i18n.js'
import {
  DEFAULT_IMAGE_MAX_DIMENSION,
  resizeImage,
  type Tool,
  type ToolContext,
} from '@coworker/core'

const GET_CONTENT_MAX_CHARS = 3000
/** Owner of a session opened by the main loop, which names no owner in its calls. */
const MAIN_THREAD = 'main'

export interface BrowserLocator {
  click(options?: { timeout?: number }): Promise<void>
  fill(value: string, options?: { timeout?: number }): Promise<void>
  selectOption(value: string, options?: { timeout?: number }): Promise<unknown>
  hover(options?: { timeout?: number }): Promise<void>
  press(key: string, options?: { timeout?: number }): Promise<void>
  innerText(): Promise<string>
  innerHTML(): Promise<string>
}

export interface BrowserPage {
  readonly url: string
  goto(
    url: string,
    options?: { waitUntil?: 'load' | 'domcontentloaded' | 'networkidle'; timeout?: number },
  ): Promise<unknown>
  title(): Promise<string>
  screenshot(options?: { path?: string; fullPage?: boolean }): Promise<Buffer>
  locator(selector: string): BrowserLocator
  evaluate<T = unknown>(script: string): Promise<T>
  innerText(selector: string): Promise<string>
  content(): Promise<string>
  waitForTimeout?(ms: number): Promise<void>
  mouse?: { wheel(deltaX: number, deltaY: number): Promise<void> }
}

export interface BrowserContext {
  readonly pages: BrowserPage[]
  addCookies?(cookies: Array<Record<string, unknown>>): Promise<void>
  newPage(): Promise<BrowserPage>
  close?(): Promise<void>
}

export interface BrowserInstance {
  newContext(options?: Record<string, unknown>): Promise<BrowserContext>
  close(): Promise<void>
}

export interface BrowserDriver {
  launch(options?: { headless?: boolean }): Promise<BrowserInstance>
  stop?(): Promise<void>
}

export interface BrowserSession {
  session_id: string
  /** Thread that opened the session and alone may use it: main, a sprite, or a bubble. */
  owner: string
  url: string
  created_at: number
  screenshot_count: number
  browser: BrowserInstance | null
  context: BrowserContext | null
  page: BrowserPage | null
}

export interface BrowserSessionStoreOptions {
  screenshotsDir?: string
  driver?: BrowserDriver
  driverFactory?: () => Promise<BrowserDriver>
}

interface PlaywrightModuleLike {
  chromium: {
    launch(options?: { headless?: boolean }): Promise<{
      newContext(options?: Record<string, unknown>): Promise<{
        pages?: () => BrowserPage[]
        addCookies?: (cookies: Array<Record<string, unknown>>) => Promise<void>
        newPage(): Promise<BrowserPage>
        close(): Promise<void>
      }>
      close(): Promise<void>
    }>
  }
}

function wrapPlaywrightModule(mod: PlaywrightModuleLike): BrowserDriver {
  return {
    async launch(options) {
      const browser = await mod.chromium.launch({ headless: options?.headless ?? true })
      return {
        async newContext(ctxOpts) {
          const ctx = await browser.newContext(ctxOpts)
          return {
            get pages() {
              return typeof ctx.pages === 'function' ? ctx.pages() : []
            },
            addCookies: ctx.addCookies ? (c) => ctx.addCookies!(c) : undefined,
            newPage: () => ctx.newPage(),
            close: () => ctx.close(),
          }
        },
        close: () => browser.close(),
      }
    },
  }
}

async function defaultLoadPlaywrightDriver(): Promise<BrowserDriver> {
  const candidates = ['playwright', 'playwright-core'] as const
  for (const pkg of candidates) {
    try {
      const loaded = (await import(pkg)) as unknown as PlaywrightModuleLike
      if (loaded?.chromium && typeof loaded.chromium.launch === 'function') {
        return wrapPlaywrightModule(loaded)
      }
    } catch {
      // try next package
    }
  }
  throw new Error(
    'Playwright is not installed. Run `pnpm install` and `pnpm run browser:install chromium` to use browser_* tools.',
  )
}

function isVisionNoteSupported(note: string): string {
  return note ? tr('vision.parenthesized_note', { note }) : ''
}

function defaultBrowserLocale(): string {
  return currentLocale() === 'en' ? 'en-US' : 'zh-CN'
}

function shapeLaunchErrorForDiagnostics(message: string): string {
  const line = message.split(/\r?\n/)[0] ?? ''
  return (
    line
      .replace(/https?:\/\/\S+/gi, '[url]')
      .replace(/file:\/\/\S+/gi, '[path]')
      .replace(/\b[A-Za-z]:[\\/][^\s"'<>|)]+/g, '[path]')
      .replace(/\/(?:Users|home|root|tmp|var|opt|private|mnt)\/[^\s"'<>|)]+/gi, '[path]')
      .slice(0, 200) || 'unknown error'
  )
}

/**
 * Holds active browser sessions and lazily initializes Playwright (or a test driver).
 */
export class BrowserSessionStore {
  readonly screenshotsDir: string
  private readonly sessions = new Map<string, BrowserSession>()
  private driver: BrowserDriver | null
  private stopped = false
  private lastLaunchError: string | null = null
  private readonly driverFactory: () => Promise<BrowserDriver>

  constructor(options: BrowserSessionStoreOptions = {}) {
    this.screenshotsDir = options.screenshotsDir ?? path.resolve('data/browser_screenshots')
    this.driver = options.driver ?? null
    this.driverFactory = options.driverFactory ?? defaultLoadPlaywrightDriver
  }

  private recordLaunchError(error: unknown): void {
    const message = error instanceof Error ? error.message : String(error)
    this.lastLaunchError = shapeLaunchErrorForDiagnostics(message)
  }

  async getDriver(): Promise<BrowserDriver> {
    if (!this.driver) {
      try {
        this.driver = await this.driverFactory()
      } catch (error) {
        this.recordLaunchError(error)
        throw error
      }
    }
    return this.driver
  }

  async open(options: {
    url: string
    /** Thread the session belongs to; the main loop when omitted. */
    owner?: string
    headless?: boolean
    viewportWidth?: number
    viewportHeight?: number
    timeoutMs?: number
    locale?: string
    timezoneId?: string
    userAgent?: string
    ignoreHttpsErrors?: boolean
    extraHttpHeaders?: Record<string, string>
    cookies?: Array<Record<string, unknown>>
    signal?: AbortSignal
  }): Promise<{ session: BrowserSession; title: string }> {
    if (this.stopped) {
      throw new Error('Browser session store has been stopped')
    }
    if (options.signal?.aborted) {
      throw new Error('Browser open cancelled before launch')
    }
    const sessionId = randomBytes(4).toString('hex')
    const session: BrowserSession = {
      session_id: sessionId,
      owner: options.owner ?? MAIN_THREAD,
      url: options.url,
      created_at: Date.now(),
      screenshot_count: 0,
      browser: null,
      context: null,
      page: null,
    }
    this.sessions.set(sessionId, session)

    const isAborted = (): boolean =>
      this.stopped || this.sessions.get(sessionId) !== session || Boolean(options.signal?.aborted)

    let browser: BrowserInstance | null = null
    try {
      const driver = await this.getDriver()
      if (isAborted()) {
        throw new Error('Browser session was closed before launch completed')
      }
      try {
        browser = await driver.launch({ headless: options.headless ?? true })
        this.lastLaunchError = null
      } catch (error) {
        this.recordLaunchError(error)
        throw error
      }
      if (isAborted()) {
        throw new Error('Browser session was closed during launch')
      }
      const ctxOpts: Record<string, unknown> = {
        viewport: {
          width: options.viewportWidth ?? 1280,
          height: options.viewportHeight ?? 720,
        },
        ignoreHTTPSErrors: options.ignoreHttpsErrors ?? false,
        locale: options.locale?.trim() || defaultBrowserLocale(),
      }
      if (options.timezoneId) ctxOpts['timezoneId'] = options.timezoneId
      if (options.userAgent) ctxOpts['userAgent'] = options.userAgent
      if (options.extraHttpHeaders) ctxOpts['extraHTTPHeaders'] = options.extraHttpHeaders

      const context = await browser.newContext(ctxOpts)
      if (isAborted()) {
        throw new Error('Browser session was closed during context creation')
      }
      if (options.cookies && options.cookies.length > 0 && context.addCookies) {
        await context.addCookies(options.cookies)
      }
      const page = await context.newPage()
      if (isAborted()) {
        throw new Error('Browser session was closed before navigation')
      }
      await page.goto(options.url, {
        waitUntil: 'domcontentloaded',
        timeout: options.timeoutMs ?? 30_000,
      })
      if (isAborted()) {
        throw new Error('Browser session was closed during navigation')
      }
      session.browser = browser
      session.context = context
      session.page = page
      session.url = page.url || options.url
      const title = await page.title().catch(() => '')
      return { session, title }
    } catch (err) {
      if (browser) {
        await browser.close().catch(() => {})
      }
      if (this.sessions.get(sessionId) === session) {
        this.sessions.delete(sessionId)
      }
      throw err
    }
  }

  get(sessionId: string): BrowserSession | undefined {
    return this.sessions.get(sessionId)
  }

  remove(sessionId: string): boolean {
    return this.sessions.delete(sessionId)
  }

  all(): BrowserSession[] {
    return [...this.sessions.values()]
  }

  /** Safe runtime diagnostics: counts only, plus the latest launch error text. */
  diagnostics(): {
    active_sessions: number
    open_pages: number
    last_launch_error: string | null
  } {
    let openPages = 0
    for (const session of this.sessions.values()) {
      if (session.page) openPages += 1
    }
    return {
      active_sessions: this.sessions.size,
      open_pages: openPages,
      last_launch_error: this.lastLaunchError,
    }
  }

  /**
   * Closes and removes every session a thread opened. A bubble calls this when
   * it ends so its browsers never outlive it; sessions of the main thread and
   * of other bubbles are left alone. Returns the number of sessions removed.
   */
  async closeByOwner(owner: string): Promise<number> {
    const owned: Array<[string, BrowserSession]> = []
    for (const [sessionId, session] of this.sessions) {
      if (session.owner !== owner) continue
      // Removed first so a concurrent call cannot reuse a closing session.
      this.sessions.delete(sessionId)
      owned.push([sessionId, session])
    }
    for (const [, session] of owned) {
      if (!session.browser) continue
      await session.browser.close().catch(() => {})
    }
    return owned.length
  }

  async stop(): Promise<void> {
    this.stopped = true
    const current = [...this.sessions.values()]
    this.sessions.clear()
    for (const s of current) {
      if (s.browser) {
        await s.browser.close().catch(() => {})
      }
    }
    if (this.driver?.stop) {
      await this.driver.stop().catch(() => {})
    }
    this.driver = null
  }
}

function sanitizeScreenshotFilename(raw: string, fallbackName: string): string {
  const cleaned = path.basename(raw.trim())
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    return fallbackName
  }
  return cleaned.toLowerCase().endsWith('.png') ? cleaned : `${cleaned}.png`
}

async function runWithTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  onTimeout: () => Error,
): Promise<T> {
  let timer: NodeJS.Timeout | null = null
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(onTimeout()), timeoutMs)
        timer.unref?.()
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

export interface BrowserToolsOptions {
  /**
   * Owner for top-level calls from the runtime this tool set belongs to.
   * Defaults to the main thread; an explicit ToolContext.owner (a bubble)
   * still takes precedence so its sessions stay isolated from its parent.
   */
  defaultOwner?: string
  /**
   * Longest side a screenshot may have before it is scaled down for the model
   * (Python's `agent.image_max_dimension`). `full_resolution` bypasses it.
   */
  imageMaxDimension?: number
  /**
   * Optional liveness check for delegated callers (e.g. a Bubble that inherits
   * Main/Sprite's browser tools); throws if that caller's scope was closed.
   */
  assertOwnerLive?: (owner: string) => void
}

/**
 * Create the 7 browser_* automation tools aligned with Python `src/coworker/tools/browser_tools.py`.
 * A session belongs to the thread that opened it (`ToolContext.owner`): the
 * tools refuse another thread's session and list only the caller's own.
 */
export function createBrowserTools(
  store: BrowserSessionStore,
  options: BrowserToolsOptions = {},
): Tool[] {
  const imageMaxDimension = options.imageMaxDimension ?? DEFAULT_IMAGE_MAX_DIMENSION

  /**
   * The thread a call runs for: a bubble names itself; top-level calls use
   * their tool set's owner, defaulting to the main thread.
   */
  const ownerOf = (ctx: ToolContext): string => ctx.owner ?? options.defaultOwner ?? MAIN_THREAD
  /**
   * The session a call names when the calling thread opened it, `undefined`
   * when there is none. A bubble inherits the main thread's session ids with
   * its context; another thread's session is refused here, so a bubble can
   * neither drive nor close its pages.
   */
  const ownSession = (sessionId: string, ctx: ToolContext): BrowserSession | undefined => {
    const session = store.get(sessionId)
    if (session && session.owner !== ownerOf(ctx)) {
      throw new Error(trBrowser('tool_result.browser.foreign_session', { id: sessionId }))
    }
    return session
  }

  const browserOpenTool: Tool = {
    definition: {
      name: 'browser_open',
      activityKind: 'explore',
      description: '启动浏览器并导航到指定 URL，返回 session_id 供后续工具使用',
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string', description: '要打开的网页 URL' },
          headless: {
            type: 'boolean',
            description: '是否无头模式（默认 true）',
            default: true,
          },
          viewport_width: {
            type: 'integer',
            description: '窗口宽度（像素，默认 1280）',
            default: 1280,
          },
          viewport_height: {
            type: 'integer',
            description: '窗口高度（像素，默认 720）',
            default: 720,
          },
          timeout_ms: {
            type: 'integer',
            description: '页面加载超时毫秒数（默认 30000）',
            default: 30000,
          },
          locale: { type: 'string', description: '浏览器语言区域，如 zh-CN、en-US' },
          timezone_id: {
            type: 'string',
            description: '时区 ID，如 Asia/Shanghai、America/New_York',
          },
          user_agent: { type: 'string', description: '自定义 User-Agent 字符串' },
          ignore_https_errors: {
            type: 'boolean',
            description: '是否忽略 HTTPS 证书错误（默认 false）',
            default: false,
          },
          extra_http_headers: { type: 'object', description: '附加到每个请求的 HTTP 头' },
          cookies: {
            type: 'array',
            description: '预设 Cookie 列表',
            items: { type: 'object' },
          },
        },
        required: ['url'],
      },
    },
    async execute(args, ctx) {
      const owner = ownerOf(ctx)
      options.assertOwnerLive?.(owner)
      const url = String(args['url'] ?? '').trim()
      if (!url) throw new Error('url is required')
      const { session, title } = await store.open({
        url,
        owner,
        signal: ctx.signal,
        headless: typeof args['headless'] === 'boolean' ? args['headless'] : true,
        viewportWidth: typeof args['viewport_width'] === 'number' ? args['viewport_width'] : 1280,
        viewportHeight: typeof args['viewport_height'] === 'number' ? args['viewport_height'] : 720,
        timeoutMs: typeof args['timeout_ms'] === 'number' ? args['timeout_ms'] : 30_000,
        locale: typeof args['locale'] === 'string' ? args['locale'] : undefined,
        timezoneId: typeof args['timezone_id'] === 'string' ? args['timezone_id'] : undefined,
        userAgent: typeof args['user_agent'] === 'string' ? args['user_agent'] : undefined,
        ignoreHttpsErrors:
          typeof args['ignore_https_errors'] === 'boolean' ? args['ignore_https_errors'] : false,
        extraHttpHeaders:
          args['extra_http_headers'] &&
          typeof args['extra_http_headers'] === 'object' &&
          !Array.isArray(args['extra_http_headers'])
            ? (args['extra_http_headers'] as Record<string, string>)
            : undefined,
        cookies: Array.isArray(args['cookies'])
          ? (args['cookies'] as Array<Record<string, unknown>>)
          : undefined,
      })
      return `session_id=${session.session_id}\nurl=${session.url}\ntitle=${title}`
    },
  }

  const browserScreenshotTool: Tool = {
    definition: {
      name: 'browser_screenshot',
      activityKind: 'explore',
      description: '对当前浏览器页面截图，保存为 PNG 文件并返回文件路径',
      parameters: {
        type: 'object',
        properties: {
          session_id: { type: 'string', description: 'browser_open 返回的 session_id' },
          full_page: { type: 'boolean', description: '是否截取整页（默认 false）', default: false },
          filename: { type: 'string', description: '可选截图文件名' },
        },
        required: ['session_id'],
      },
    },
    async execute(args, ctx) {
      const sessionId = String(args['session_id'] ?? '')
      const session = ownSession(sessionId, ctx)
      if (!session || !session.page) {
        throw new Error(`Session ${sessionId} not found`)
      }
      mkdirSync(store.screenshotsDir, { recursive: true })
      session.screenshot_count += 1
      const fallback = `${sessionId}_${session.screenshot_count}.png`
      const filename =
        typeof args['filename'] === 'string' && args['filename'].trim()
          ? sanitizeScreenshotFilename(args['filename'], fallback)
          : fallback
      const outPath = path.resolve(store.screenshotsDir, filename)
      await session.page.screenshot({
        path: outPath,
        fullPage: Boolean(args['full_page']),
      })
      return trBrowser('tool_result.browser.screenshot_saved', { path: outPath })
    },
  }

  const browserActionTool: Tool = {
    definition: {
      name: 'browser_action',
      activityKind: 'explore',
      description:
        '在浏览器页面执行交互操作。action 支持 click、type、fill、select、hover、press_key、navigate、scroll、wait、evaluate。',
      parameters: {
        type: 'object',
        properties: {
          session_id: { type: 'string', description: 'browser_open 返回的 session_id' },
          action: {
            type: 'string',
            enum: [
              'click',
              'type',
              'fill',
              'select',
              'hover',
              'press_key',
              'navigate',
              'scroll',
              'wait',
              'evaluate',
            ],
          },
          selector: {
            type: 'string',
            description: '目标元素选择器（navigate 操作时也可填写 URL）',
          },
          value: { type: 'string', description: '输入文本 / 选项值 / 按键名 / 滚动方向' },
          url: { type: 'string', description: 'navigate 目标 URL' },
          script: { type: 'string', description: 'evaluate 执行的 JS 代码' },
          wait_ms: { type: 'integer', description: 'wait 等待毫秒数（默认 1000）', default: 1000 },
        },
        required: ['session_id', 'action'],
      },
    },
    async execute(args, ctx) {
      const sessionId = String(args['session_id'] ?? '')
      const session = ownSession(sessionId, ctx)
      if (!session || !session.page) {
        throw new Error(`Session ${sessionId} not found`)
      }
      const page = session.page
      const action = String(args['action'] ?? '')
      const selector = String(args['selector'] ?? '')
      const value = String(args['value'] ?? '')
      const targetUrl = String(args['url'] ?? '').trim() || selector
      const script = String(args['script'] ?? '')
      const waitMs = typeof args['wait_ms'] === 'number' ? Math.max(0, args['wait_ms']) : 1000

      if (action === 'navigate') {
        await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 })
        session.url = page.url || targetUrl
        return trBrowser('tool_result.browser.navigated', { url: session.url })
      }
      if (action === 'click') {
        await page.locator(selector).click({ timeout: 10_000 })
        return trBrowser('tool_result.browser.clicked', { selector })
      }
      if (action === 'type' || action === 'fill') {
        await page.locator(selector).fill(value, { timeout: 10_000 })
        return trBrowser('tool_result.browser.typed', { selector })
      }
      if (action === 'select') {
        await page.locator(selector).selectOption(value, { timeout: 10_000 })
        return trBrowser('tool_result.browser.selected', { selector, value })
      }
      if (action === 'hover') {
        await page.locator(selector).hover({ timeout: 10_000 })
        return trBrowser('tool_result.browser.hovered', { selector })
      }
      if (action === 'press_key') {
        await page.locator(selector).press(value, { timeout: 10_000 })
        return trBrowser('tool_result.browser.pressed', { selector, value })
      }
      if (action === 'scroll') {
        const deltaY = Number.isFinite(Number(value)) && value !== '' ? Number(value) : 500
        if (page.mouse) {
          await page.mouse.wheel(0, deltaY)
        } else {
          await page.evaluate(`window.scrollBy(0, ${deltaY})`)
        }
        return `Scrolled ${deltaY}px`
      }
      if (action === 'wait') {
        if (page.waitForTimeout) {
          await page.waitForTimeout(waitMs)
        } else {
          await new Promise<void>((resolve) => setTimeout(resolve, waitMs))
        }
        return `Waited ${waitMs}ms`
      }
      if (action === 'evaluate') {
        const result = await runWithTimeout(
          page.evaluate(script),
          10_000,
          () => new Error(trBrowser('tool_result.browser.script_timeout')),
        )
        return typeof result === 'string' ? result : JSON.stringify(result)
      }
      throw new Error(tr('tool_result.common.unknown_action', { action }))
    },
  }

  const browserGetContentTool: Tool = {
    definition: {
      name: 'browser_get_content',
      activityKind: 'explore',
      description: `获取当前浏览器页面的内容（文本或 HTML）。每次最多返回 ${GET_CONTENT_MAX_CHARS} 字符；若内容被截断，可通过 start 参数分页获取后续内容。`,
      parameters: {
        type: 'object',
        properties: {
          session_id: { type: 'string', description: 'browser_open 返回的 session_id' },
          fmt: { type: 'string', enum: ['text', 'html'], default: 'text' },
          selector: { type: 'string', description: '可选 CSS 选择器' },
          start: { type: 'integer', default: 0 },
        },
        required: ['session_id'],
      },
    },
    async execute(args, ctx) {
      const sessionId = String(args['session_id'] ?? '')
      const session = ownSession(sessionId, ctx)
      if (!session || !session.page) {
        throw new Error(`Session ${sessionId} not found`)
      }
      const fmt = args['fmt'] === 'html' ? 'html' : 'text'
      const selector = typeof args['selector'] === 'string' ? args['selector'].trim() : ''
      const start =
        typeof args['start'] === 'number' && Number.isFinite(args['start'])
          ? Math.max(0, Math.trunc(args['start']))
          : 0
      const page = session.page
      const fullContent = selector
        ? fmt === 'text'
          ? await page.locator(selector).innerText()
          : await page.locator(selector).innerHTML()
        : fmt === 'text'
          ? await page.innerText('body')
          : await page.content()
      const total = fullContent.length
      const end = Math.min(total, start + GET_CONTENT_MAX_CHARS)
      let chunk = fullContent.slice(start, end)
      if (end < total) {
        chunk += `\n\n${trBrowser('tool_result.browser.content_truncated', { total, start, end })}`
      }
      return chunk
    },
  }

  const browserCloseTool: Tool = {
    definition: {
      name: 'browser_close',
      activityKind: 'explore',
      description: '关闭指定浏览器 session，并返回其中所有页面的标题和链接',
      parameters: {
        type: 'object',
        properties: {
          session_id: { type: 'string', description: '要关闭的 session_id' },
        },
        required: ['session_id'],
      },
    },
    async execute(args, ctx) {
      const sessionId = String(args['session_id'] ?? '')
      const session = ownSession(sessionId, ctx)
      if (!session) {
        throw new Error(`Session ${sessionId} not found`)
      }
      const pages: Array<[string, string]> = []
      for (const page of session.context?.pages ?? []) {
        const title = await page.title().catch(() => '')
        pages.push([title, page.url])
      }
      store.remove(sessionId)
      if (session.browser) {
        await session.browser.close().catch(() => {})
      }
      const summary = pages
        .map(([title, url], idx) => `${idx + 1}. title=${title}\n   url=${url}`)
        .join('\n')
      let content = trBrowser('tool_result.browser.closed', { id: sessionId })
      if (summary) {
        content += `\n${trBrowser('tool_result.browser.pages')}\n${summary}`
      }
      return content
    },
  }

  const browserViewTool: Tool = {
    visionModelOnly: true,
    definition: {
      name: 'browser_view',
      activityKind: 'explore',
      description: '对当前浏览器页面截图，直接返回图片供视觉模型查看',
      parameters: {
        type: 'object',
        properties: {
          session_id: { type: 'string', description: 'browser_open 返回的 session_id' },
          full_page: { type: 'boolean', default: false, description: '是否截取整页' },
          full_resolution: {
            type: 'boolean',
            default: false,
            description: '是否使用原始分辨率而不缩放',
          },
        },
        required: ['session_id'],
      },
    },
    async execute(args, ctx) {
      const sessionId = String(args['session_id'] ?? '')
      const session = ownSession(sessionId, ctx)
      if (!session || !session.page) {
        throw new Error(`Session ${sessionId} not found`)
      }
      const raw = Buffer.from(
        await session.page.screenshot({ fullPage: Boolean(args['full_page']) }),
      )
      // full_resolution keeps every pixel; otherwise the long side is capped like view_image.
      const prepared =
        args['full_resolution'] === true
          ? { data: raw, mediaType: 'image/png', note: '' }
          : await resizeImage(raw, 'image/png', imageMaxDimension)
      const desc = trBrowser('tool_result.browser.view', {
        id: sessionId,
        url: session.url,
        // isVisionNoteSupported adds the parentheses around a non-empty note.
        note: isVisionNoteSupported(prepared.note),
      })
      const content_blocks: ContentBlock[] = [
        {
          type: 'image',
          source: {
            type: 'base64',
            media_type: prepared.mediaType,
            data: prepared.data.toString('base64'),
          },
        },
        { type: 'text', text: desc },
      ]
      return { content: desc, content_blocks }
    },
  }

  const browserListSessionsTool: Tool = {
    definition: {
      name: 'browser_list_sessions',
      activityKind: 'explore',
      description: '列出当前所有活跃的浏览器 session 及其 URL',
      parameters: { type: 'object', properties: {} },
    },
    async execute(_args, ctx) {
      // Only the calling thread's sessions: another thread's are not its business.
      const sessions = store.all().filter((session) => session.owner === ownerOf(ctx))
      if (sessions.length === 0) {
        return trBrowser('tool_result.browser.none')
      }
      return sessions.map((s) => `session_id=${s.session_id}  url=${s.url}`).join('\n')
    },
  }

  return [
    browserOpenTool,
    browserScreenshotTool,
    browserActionTool,
    browserGetContentTool,
    browserCloseTool,
    browserViewTool,
    browserListSessionsTool,
  ].map(localizeBrowserTool)
}
