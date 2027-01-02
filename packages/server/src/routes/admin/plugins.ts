import { readFileSync, realpathSync, statSync } from 'node:fs'
import path from 'node:path'
import { tr } from '@coworker/i18n'
import { PluginHostError } from '@coworker/plugin-sdk'
import type { Hono } from 'hono'
import { buildReleaseInfoFromEntry, type AdminSseEvent } from '../../plugins/webUiRegistry.js'
import type { AdminContext } from './context.js'

const SSE_HEARTBEAT_MS = 25_000
const MAX_PLUGIN_DOC_BYTES = 512 * 1024
const PLUGIN_DOC_ROOTS = new Set(['docs', 'plugins'])

type PluginDocLanguage = 'zh' | 'en'

interface PluginDocGitHub {
  readonly owner: string
  readonly repo: string
  readonly ref: string
}

interface PluginDocSource {
  readonly docPath: string
  readonly github?: PluginDocGitHub
}

function decodePluginId(raw: string | undefined): string {
  const value = (raw ?? '').trim()
  if (!value) return ''
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

function isAllowedPluginDocPath(docPath: string): boolean {
  if (!docPath || docPath.includes('\\') || !docPath.toLowerCase().endsWith('.md')) return false
  const segments = docPath.split('/')
  if (segments.some((segment) => !segment || segment === '.' || segment === '..')) return false
  return PLUGIN_DOC_ROOTS.has(segments[0] ?? '')
}

function parseGitHubBlobDoc(docsUrl: string): PluginDocSource | null {
  let url: URL
  try {
    url = new URL(docsUrl)
  } catch {
    return null
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null
  if (url.hostname.toLowerCase() !== 'github.com') return null
  const segments = url.pathname.split('/').filter(Boolean)
  if (segments.length < 5 || segments[2] !== 'blob') return null
  const owner = segments[0] ?? ''
  const repo = segments[1] ?? ''
  const ref = segments[3] ?? ''
  const decoded: string[] = []
  for (const segment of segments.slice(4)) {
    try {
      decoded.push(decodeURIComponent(segment))
    } catch {
      return null
    }
  }
  const docPath = decoded.join('/')
  if (!isAllowedPluginDocPath(docPath)) return null
  return { docPath, github: { owner, repo, ref } }
}

function parseRelativeDoc(docsUrl: string): PluginDocSource | null {
  if (docsUrl.startsWith('//') || docsUrl.includes('\\')) return null
  const clean = docsUrl.split(/[?#]/, 1)[0] ?? ''
  const docPath = clean.replace(/^\/+/, '')
  return isAllowedPluginDocPath(docPath) ? { docPath } : null
}

function parsePluginDocSource(docsUrl: string): PluginDocSource | null {
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(docsUrl)) return parseGitHubBlobDoc(docsUrl)
  return parseRelativeDoc(docsUrl)
}

function pluginDocCandidates(docPath: string, language: PluginDocLanguage): string[] {
  if (docPath.toLowerCase().endsWith('.en.md')) {
    const base = docPath.slice(0, -'.en.md'.length)
    return language === 'en' ? [docPath, `${base}.md`] : [`${base}.md`, docPath]
  }
  const base = docPath.slice(0, -'.md'.length)
  return language === 'en' ? [`${base}.en.md`, docPath] : [docPath, `${base}.en.md`]
}

function isInsideDir(root: string, target: string): boolean {
  return target.startsWith(root + path.sep)
}

const MARKDOWN_LINK_RE = /(!?)\[([^\]]*)\]\(([^)\s]+)\)/g

function rewritePluginDocLinks(
  markdown: string,
  relativePath: string,
  github: PluginDocGitHub | undefined,
): string {
  if (!github) return markdown
  const docDir = path.posix.dirname(relativePath)
  const blobBase = `https://github.com/${github.owner}/${github.repo}/blob/${github.ref}`
  const rawBase = `https://raw.githubusercontent.com/${github.owner}/${github.repo}/${github.ref}`

  const rewriteTarget = (target: string, image: boolean): string => {
    if (!target || target.startsWith('#') || target.startsWith('//')) return target
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(target)) return target
    const match = /^([^?#]*)([?#].*)?$/.exec(target)
    const rawTarget = match?.[1] ?? ''
    const suffix = match?.[2] ?? ''
    if (!rawTarget) return target
    const resolved = rawTarget.startsWith('/')
      ? path.posix.normalize(rawTarget.slice(1))
      : path.posix.normalize(path.posix.join(docDir, rawTarget))
    if (!resolved || resolved === '.' || resolved === '..' || resolved.startsWith('../')) {
      return target
    }
    return `${image ? rawBase : blobBase}/${resolved}${suffix}`
  }

  const rewriteSegment = (segment: string): string =>
    segment.replace(MARKDOWN_LINK_RE, (whole, bang: string, label: string, target: string) => {
      const next = rewriteTarget(target, bang === '!')
      return next === target ? whole : `${bang}[${label}](${next})`
    })

  let fence: '`' | '~' | null = null
  return markdown
    .split('\n')
    .map((line) => {
      const fenceMatch = /^\s*(`{3,}|~{3,})/.exec(line)
      if (fenceMatch) {
        const marker = (fenceMatch[1] ?? '```')[0] as '`' | '~'
        if (!fence) fence = marker
        else if (fence === marker) fence = null
        return line
      }
      if (fence) return line
      if (!line.includes('`')) return rewriteSegment(line)
      return line
        .split('`')
        .map((part, index) => (index % 2 === 0 ? rewriteSegment(part) : part))
        .join('`')
    })
    .join('\n')
}

function readPluginDoc(
  workspaceRoot: string,
  source: PluginDocSource,
  language: PluginDocLanguage,
): { markdown: string; relativePath: string; language: PluginDocLanguage } | null {
  let realRoot: string
  try {
    realRoot = realpathSync(path.resolve(workspaceRoot))
  } catch {
    return null
  }
  for (const relativePath of pluginDocCandidates(source.docPath, language)) {
    const candidate = path.resolve(realRoot, relativePath)
    if (!isInsideDir(realRoot, candidate)) continue
    let realCandidate: string
    try {
      realCandidate = realpathSync(candidate)
    } catch {
      continue
    }
    if (!isInsideDir(realRoot, realCandidate)) continue
    let stat: ReturnType<typeof statSync>
    try {
      stat = statSync(realCandidate)
    } catch {
      continue
    }
    if (!stat.isFile() || stat.size > MAX_PLUGIN_DOC_BYTES) continue
    let raw: string
    try {
      raw = readFileSync(realCandidate, 'utf8')
    } catch {
      continue
    }
    return {
      markdown: rewritePluginDocLinks(raw, relativePath, source.github),
      relativePath,
      language: relativePath.toLowerCase().endsWith('.en.md') ? 'en' : 'zh',
    }
  }
  return null
}

export function registerPluginRoutes(app: Hono, ctx: AdminContext): void {
  const { config, pluginHost, webUiRegistry, audit } = ctx
  const releaseInfo =
    ctx.options.releaseInfo ?? webUiRegistry?.release ?? buildReleaseInfoFromEntry()

  app.get('/plugins', (c) => {
    if (!pluginHost) {
      return c.json({
        plugins: [],
        external_allowed: config.plugins.allowExternal,
        host_enabled: false,
      })
    }
    return c.json({
      plugins: pluginHost.listStatuses(),
      external_allowed: config.plugins.allowExternal,
      host_enabled: true,
    })
  })

  app.get('/plugins/ui-manifest', (c) => {
    if (!webUiRegistry) {
      return c.json({
        webApiVersion: 1,
        surface: 'admin',
        principal: 'admin',
        release: releaseInfo,
        plugins: [],
      })
    }
    c.header('Cache-Control', 'no-store')
    return c.json(webUiRegistry.buildManifest({ surface: 'admin', principal: 'admin' }))
  })

  app.get('/plugins/:id/docs', (c) => {
    if (!pluginHost) {
      return c.json({ detail: tr('api.plugins.unavailable') }, 503)
    }
    const id = decodePluginId(c.req.param('id'))
    const status = id ? pluginHost.listStatuses().find((item) => item.id === id) : undefined
    if (!status) {
      return c.json({ detail: tr('api.plugins.not_found', { id }) }, 404)
    }
    const source =
      status.trustTier === 'builtin' && status.docsUrl ? parsePluginDocSource(status.docsUrl) : null
    if (!source) {
      return c.json({ detail: tr('api.plugins.docs_unavailable') }, 404)
    }
    const language: PluginDocLanguage = c.req.query('lang') === 'en' ? 'en' : 'zh'
    const doc = readPluginDoc(ctx.workspaceRoot, source, language)
    if (!doc) {
      return c.json({ detail: tr('api.plugins.docs_not_found') }, 404)
    }
    c.header('Cache-Control', 'no-store')
    return c.json({
      markdown: doc.markdown,
      language: doc.language,
      path: doc.relativePath,
    })
  })

  app.post('/plugins/:id/enable', async (c) => {
    if (!pluginHost) {
      return c.json({ detail: tr('api.plugins.unavailable') }, 503)
    }
    const id = decodePluginId(c.req.param('id'))
    if (!id || !pluginHost.has(id)) {
      return c.json({ detail: tr('api.plugins.not_found', { id }) }, 404)
    }
    try {
      const plugin = await pluginHost.enable(id)
      audit(c, 'plugin.enable', id)
      return c.json({ plugin })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      audit(c, 'plugin.enable', id, 'failed', message)
      const status = error instanceof PluginHostError && error.code === 'unknown_plugin' ? 404 : 400
      return c.json({ detail: tr('api.plugins.action_failed', { error: message }) }, status)
    }
  })

  app.post('/plugins/:id/disable', async (c) => {
    if (!pluginHost) {
      return c.json({ detail: tr('api.plugins.unavailable') }, 503)
    }
    const id = decodePluginId(c.req.param('id'))
    if (!id || !pluginHost.has(id)) {
      return c.json({ detail: tr('api.plugins.not_found', { id }) }, 404)
    }
    const cascaded = pluginHost.previewDisable(id)
    try {
      const plugin = await pluginHost.disable(id)
      audit(c, 'plugin.disable', id)
      return c.json({ plugin, cascaded })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      audit(c, 'plugin.disable', id, 'failed', message)
      const status =
        error instanceof PluginHostError && error.code === 'unknown_plugin'
          ? 404
          : error instanceof PluginHostError && error.code === 'critical_plugin_protected'
            ? 409
            : 400
      return c.json({ detail: tr('api.plugins.action_failed', { error: message }) }, status)
    }
  })

  app.post('/plugins/:id/reload', async (c) => {
    if (!pluginHost) {
      return c.json({ detail: tr('api.plugins.unavailable') }, 503)
    }
    const id = decodePluginId(c.req.param('id'))
    if (!id || !pluginHost.has(id)) {
      return c.json({ detail: tr('api.plugins.not_found', { id }) }, 404)
    }
    try {
      const plugin = await pluginHost.reload(id)
      audit(c, 'plugin.reload', id)
      return c.json({ plugin })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      audit(c, 'plugin.reload', id, 'failed', message)
      const status = error instanceof PluginHostError && error.code === 'unknown_plugin' ? 404 : 400
      return c.json({ detail: tr('api.plugins.action_failed', { error: message }) }, status)
    }
  })

  app.get('/events', (c) => {
    const encoder = new TextEncoder()
    let cleanup: (() => void) | null = null
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        let closed = false
        const writeRaw = (chunk: string) => {
          if (closed) return
          try {
            controller.enqueue(encoder.encode(chunk))
          } catch {
            dispose()
          }
        }
        const writeEvent = (event: AdminSseEvent) => {
          writeRaw(`data: ${JSON.stringify(event)}\n\n`)
        }
        const heartbeat = setInterval(() => {
          writeRaw(': ping\n\n')
        }, SSE_HEARTBEAT_MS)
        if (typeof heartbeat.unref === 'function') heartbeat.unref()
        const unsubscribe = webUiRegistry ? webUiRegistry.subscribeEvents(writeEvent) : () => {}
        const onAbort = () => dispose()
        const dispose = () => {
          if (closed) return
          closed = true
          clearInterval(heartbeat)
          unsubscribe()
          c.req.raw.signal.removeEventListener('abort', onAbort)
          try {
            controller.close()
          } catch {
            // Already closed.
          }
        }
        cleanup = dispose
        if (c.req.raw.signal.aborted) {
          dispose()
          return
        }
        c.req.raw.signal.addEventListener('abort', onAbort, { once: true })
        writeEvent({ type: 'hello', release: webUiRegistry?.release ?? releaseInfo })
      },
      cancel() {
        cleanup?.()
      },
    })

    return new Response(stream, {
      status: 200,
      headers: {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      },
    })
  })
}
