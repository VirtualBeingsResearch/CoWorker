import { createHash, randomBytes } from 'node:crypto'
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import path from 'node:path'
import { coworkerVersion } from '@coworker/core'
import type { ChannelHealthReport } from '@coworker/channel-contracts'
import type { CoworkerPluginHost } from '@coworker/plugin-host'
import { PluginHostError, type Dispose } from '@coworker/plugin-sdk'
import {
  WEB_CONTRACTS_API_VERSION,
  WEB_UI_EXTENSION_POINT,
  type DeclarativeConfigUi,
  type ChannelDisplayMeta,
  type StandalonePageDescriptor,
  type WebPrincipalKind,
  type WebUiContribution,
  type WebUiSurface,
} from '@coworker/server-contracts'
import { readBuildStamp } from '../buildStamp.js'

export interface WebReleaseInfo {
  readonly version: string
  readonly commit: string | null
  readonly hash: string
}

export interface UiManifestPluginEntry {
  readonly id: string
  readonly contributionId: string
  readonly version: string
  readonly trustTier: 'builtin' | 'local'
  readonly displayName: string
  readonly surface: WebUiSurface
  readonly principals: readonly WebPrincipalKind[]
  readonly rev: string
  readonly entryUrl: string | null
  readonly cssUrls: readonly string[]
  readonly incompatible?: boolean
  readonly error?: string
  readonly declarativeConfig?: DeclarativeConfigUi
  readonly channelMeta?: ChannelDisplayMeta
  readonly standalonePage?: {
    readonly slug: string
    readonly href: string
    readonly principals: readonly WebPrincipalKind[]
    readonly entryLink?: StandalonePageDescriptor['entryLink']
  }
  readonly locales?: Readonly<Record<'zh-CN' | 'en', Readonly<Record<string, string>>>>
}

export interface UiManifestResponse {
  readonly webApiVersion: number
  readonly surface: 'admin' | 'public'
  readonly principal: WebPrincipalKind
  readonly release: WebReleaseInfo
  readonly plugins: readonly UiManifestPluginEntry[]
}

export type AdminSseEvent =
  | { readonly type: 'hello'; readonly release: WebReleaseInfo }
  | { readonly type: 'plugin.graph_changed'; readonly pluginId: string; readonly state: string }
  | { readonly type: 'config.patched'; readonly groups: readonly string[] }
  | {
      readonly type: 'channel.status_changed'
      readonly channelId: string
      readonly health: ChannelHealthReport
    }

export const DEFAULT_STANDALONE_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self' ws: wss:; frame-ancestors 'none'"

/** Strict sandbox CSP applied to image/svg+xml responses to block same-origin SVG script execution. */
export const SVG_SANDBOX_CSP = "default-src 'none'; style-src 'unsafe-inline'; sandbox"

const CSP_PRINTABLE_ASCII_RE = /^[\x20-\x7e]+$/
const CSP_DIRECTIVE_NAME_RE = /^[a-z][a-z0-9-]*$/
const RESTRICTED_SCRIPT_DIRECTIVES = new Set(['default-src', 'script-src', 'script-src-elem'])
const FORBIDDEN_SCRIPT_TOKENS = new Set(["'unsafe-inline'", "'unsafe-eval'", '*', 'data:', 'blob:'])

/**
 * Validates an optional per-plugin Tier 3 Content-Security-Policy override:
 * rejects malformed/control characters, empty or semicolon-only policies,
 * unsafe script directives, and weakened `frame-ancestors`.
 */
export function validateStandaloneCsp(csp: unknown): { ok: boolean; reason?: string } {
  if (typeof csp !== 'string') {
    return { ok: false, reason: 'standalonePage.csp must be a string' }
  }
  const trimmed = csp.trim()
  if (!trimmed) {
    return { ok: false, reason: 'standalonePage.csp must be a non-empty string' }
  }
  if (!CSP_PRINTABLE_ASCII_RE.test(trimmed)) {
    return {
      ok: false,
      reason: 'standalonePage.csp must contain printable ASCII characters only',
    }
  }
  const directives = trimmed
    .split(';')
    .map((part) => part.trim())
    .filter(Boolean)
  if (directives.length === 0) {
    return { ok: false, reason: 'standalonePage.csp must declare at least one directive' }
  }
  for (const directive of directives) {
    const tokens = directive.split(/\s+/)
    const name = tokens[0]!.toLowerCase()
    const values = tokens.slice(1).map((token) => token.toLowerCase())
    if (!CSP_DIRECTIVE_NAME_RE.test(name)) {
      return { ok: false, reason: `Invalid CSP directive name "${tokens[0]}"` }
    }
    if (values.includes("'unsafe-eval'")) {
      return { ok: false, reason: "standalonePage.csp must not allow 'unsafe-eval'" }
    }
    if (RESTRICTED_SCRIPT_DIRECTIVES.has(name)) {
      for (const value of values) {
        if (FORBIDDEN_SCRIPT_TOKENS.has(value)) {
          return {
            ok: false,
            reason: `standalonePage.csp must not allow "${value}" in ${name}`,
          }
        }
      }
    }
    if (name === 'base-uri' && values.includes('*')) {
      return { ok: false, reason: 'standalonePage.csp must not allow "*" in base-uri' }
    }
    if (name === 'frame-ancestors') {
      if (values.length !== 1 || values[0] !== "'none'") {
        return {
          ok: false,
          reason: "standalonePage.csp frame-ancestors must stay set to 'none'",
        }
      }
    }
  }
  return { ok: true }
}

function normalizeStandaloneCsp(customCsp?: string): string {
  const trimmed = customCsp?.trim()
  if (!trimmed) return DEFAULT_STANDALONE_CSP
  const hasFrameAncestors = trimmed
    .split(';')
    .some((part) => part.trim().toLowerCase().startsWith('frame-ancestors'))
  return hasFrameAncestors ? trimmed : `${trimmed.replace(/;\s*$/, '')}; frame-ancestors 'none'`
}

const RESERVED_STANDALONE_SLUGS = new Set([
  'admin',
  'api',
  'assets',
  'p',
  'status',
  'profile',
  'messages',
  'sse',
  'logs',
  'v1',
  'health',
  'index.html',
  'favicon.png',
])

const STANDALONE_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/

const TIER2_MIME_BY_EXT: Record<string, string> = {
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
}

const TIER3_MIME_BY_EXT: Record<string, string> = {
  ...TIER2_MIME_BY_EXT,
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
}

interface AssetGrant {
  readonly token: string
  readonly key: string
  readonly pluginId: string
  readonly surface: 'admin' | 'public'
  readonly rev: string
  readonly assetsDir: string
}

interface ResolvedStandaloneEntry {
  readonly pluginId: string
  readonly descriptor: StandalonePageDescriptor
}

export function isReservedStandaloneSlug(slug: string): boolean {
  return RESERVED_STANDALONE_SLUGS.has(slug)
}

export function isValidStandaloneSlug(slug: string): boolean {
  return STANDALONE_SLUG_RE.test(slug) && !RESERVED_STANDALONE_SLUGS.has(slug)
}

export function validateWebUiContribution(item: WebUiContribution): {
  ok: boolean
  reason?: string
} {
  if (!item || typeof item !== 'object') {
    return { ok: false, reason: 'Contribution must be an object' }
  }
  if (typeof item.id !== 'string' || !item.id.trim()) {
    return { ok: false, reason: 'Contribution id must be a non-empty string' }
  }
  if (item.surface !== 'admin' && item.surface !== 'public' && item.surface !== 'both') {
    return { ok: false, reason: `Invalid surface "${String(item.surface)}"` }
  }
  if (item.principals !== undefined && !Array.isArray(item.principals)) {
    return { ok: false, reason: 'principals must be an array' }
  }
  if (item.clientBundle) {
    const bundle = item.clientBundle
    if (
      typeof bundle.entryFile !== 'string' ||
      !bundle.entryFile.trim() ||
      typeof bundle.assetsDir !== 'string' ||
      !bundle.assetsDir.trim()
    ) {
      return { ok: false, reason: 'clientBundle requires entryFile and assetsDir' }
    }
    const resolvedEntry = path.resolve(bundle.entryFile)
    const resolvedAssets = path.resolve(bundle.assetsDir)
    if (!resolvedEntry.startsWith(resolvedAssets + path.sep)) {
      return { ok: false, reason: 'clientBundle entryFile must live inside assetsDir' }
    }
    if (typeof bundle.webApiVersion !== 'number' || !Number.isInteger(bundle.webApiVersion)) {
      return { ok: false, reason: 'clientBundle webApiVersion must be an integer' }
    }
    if (bundle.cssFiles !== undefined) {
      if (!Array.isArray(bundle.cssFiles)) {
        return { ok: false, reason: 'clientBundle cssFiles must be an array' }
      }
      for (const cssRel of bundle.cssFiles) {
        if (typeof cssRel !== 'string' || !cssRel.trim()) {
          return { ok: false, reason: 'clientBundle cssFiles entries must be non-empty strings' }
        }
        const normalized = cssRel.replace(/\\/g, '/')
        if (
          normalized.startsWith('/') ||
          normalized.includes('\0') ||
          cssRel.includes('\\') ||
          normalized.split('/').some((seg) => !seg || seg === '.' || seg === '..') ||
          !normalized.toLowerCase().endsWith('.css')
        ) {
          return {
            ok: false,
            reason: `clientBundle cssFiles entry "${cssRel}" must be a safe relative .css path`,
          }
        }
      }
    }
  }
  if (item.standalonePage) {
    const page = item.standalonePage
    if (typeof page.slug !== 'string' || !isValidStandaloneSlug(page.slug)) {
      return { ok: false, reason: `Invalid or reserved standalonePage slug "${page.slug}"` }
    }
    if (typeof page.rootDir !== 'string' || !page.rootDir.trim()) {
      return { ok: false, reason: 'standalonePage requires rootDir' }
    }
    if (!Array.isArray(page.principals) || page.principals.length === 0) {
      return { ok: false, reason: 'standalonePage requires non-empty principals' }
    }
    if (page.csp !== undefined) {
      const cspCheck = validateStandaloneCsp(page.csp)
      if (!cspCheck.ok) return cspCheck
    }
  }
  return { ok: true }
}

/**
 * Resolves a request path safely inside `rootDir` with both lexical (`path.resolve`)
 * and physical (`realpathSync`) confinement so neither `..` traversal nor symlinks
 * can escape the granted plugin asset directory.
 */
function resolveSafeAssetPath(rootDir: string, rawRelativePath: string): string | null {
  if (rawRelativePath.includes('\0') || rawRelativePath.includes('\\')) return null
  const stripped = rawRelativePath.replace(/^\/+/, '')
  if (!stripped) return null

  const rawSegments = stripped.split('/')
  const decodedSegments: string[] = []
  for (const segment of rawSegments) {
    if (!segment) return null
    let decoded: string
    try {
      decoded = decodeURIComponent(segment)
    } catch {
      return null
    }
    if (
      !decoded ||
      decoded === '.' ||
      decoded === '..' ||
      decoded.includes('/') ||
      decoded.includes('\\') ||
      decoded.includes('\0')
    ) {
      return null
    }
    decodedSegments.push(decoded)
  }

  const resolvedRoot = path.resolve(rootDir)
  const lexicalTarget = path.resolve(resolvedRoot, ...decodedSegments)
  if (!lexicalTarget.startsWith(resolvedRoot + path.sep)) return null
  if (!existsSync(lexicalTarget)) return null

  let realRoot: string
  let realTarget: string
  try {
    realRoot = realpathSync(resolvedRoot)
    realTarget = realpathSync(lexicalTarget)
  } catch {
    return null
  }
  if (!realTarget.startsWith(realRoot + path.sep)) return null

  try {
    if (!statSync(realTarget).isFile()) return null
  } catch {
    return null
  }
  return realTarget
}

function defaultPrincipalsFor(surface: WebUiSurface): readonly WebPrincipalKind[] {
  return surface === 'admin' ? ['admin'] : ['anonymous', 'authenticated', 'admin']
}

function surfaceMatches(declared: WebUiSurface, requested: 'admin' | 'public'): boolean {
  return declared === 'both' || declared === requested
}

function computeBundleRev(pluginVersion: string, entryFile: string, assetsDir: string): string {
  const manifestPath = path.join(assetsDir, 'manifest.json')
  try {
    const parsed = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>
    const contentHash = parsed['contentHash']
    if (typeof contentHash === 'string' && contentHash.trim()) {
      return contentHash.trim()
    }
  } catch {
    // Fall back to entry file stat fingerprint below.
  }
  try {
    const stat = statSync(entryFile)
    return createHash('sha256')
      .update(`${pluginVersion}\0${entryFile}\0${stat.mtimeMs}\0${stat.size}`)
      .digest('hex')
      .slice(0, 16)
  } catch {
    return createHash('sha256').update(`${pluginVersion}\0missing`).digest('hex').slice(0, 16)
  }
}

export function buildReleaseInfoFromEntry(entryPath?: string): WebReleaseInfo {
  const version = coworkerVersion()
  if (entryPath) {
    const entryDir = path.dirname(entryPath)
    if (path.basename(entryDir) === 'dist') {
      const stamp = readBuildStamp(entryDir)
      if (stamp) {
        return { version, commit: stamp.commit, hash: stamp.hash.slice(0, 16) }
      }
    }
  }
  return { version, commit: null, hash: `source-${version}` }
}

function hasUnsafePathSyntax(rawRelativePath: string): boolean {
  if (rawRelativePath.includes('\0') || rawRelativePath.includes('\\')) return true
  const stripped = rawRelativePath.replace(/^\/+/, '')
  if (!stripped) return false
  for (const segment of stripped.split('/')) {
    if (!segment) continue
    let decoded: string
    try {
      decoded = decodeURIComponent(segment)
    } catch {
      return true
    }
    if (
      decoded === '.' ||
      decoded === '..' ||
      decoded.includes('/') ||
      decoded.includes('\\') ||
      decoded.includes('\0')
    ) {
      return true
    }
  }
  return false
}

export interface WebUiRegistryOptions {
  readonly pluginHost: CoworkerPluginHost
  readonly releaseInfo?: WebReleaseInfo
  readonly webDevMode?: boolean
}

/**
 * Coordinates server-side `server:web.ui` contributions:
 * - issues high-entropy Capability Path tokens per `(pluginId, surface, rev)`
 * - revokes tokens immediately whenever a plugin leaves `active` or updates `rev`
 * - enforces strict `(surface, principal)` filtering so public manifests leak zero admin metadata
 * - serves Tier 2 assets (`safeJoin + realpath`, no `.html`) and Tier 3 standalone pages with CSP
 * - fans out admin SSE events (`plugin.graph_changed`, `config.patched`)
 */
export class WebUiRegistry {
  private readonly pluginHost: CoworkerPluginHost
  private readonly webDevMode: boolean
  private releaseInfo: WebReleaseInfo
  private readonly tokenToEntry = new Map<string, AssetGrant>()
  private readonly grantKeyToToken = new Map<string, string>()
  private readonly pluginToTokens = new Map<string, Set<string>>()
  private readonly eventListeners = new Set<(event: AdminSseEvent) => void>()
  private readonly disposers: Dispose[] = []

  constructor(options: WebUiRegistryOptions) {
    this.pluginHost = options.pluginHost
    this.webDevMode = options.webDevMode ?? process.env['COWORKER_WEB_DEV'] === '1'
    this.releaseInfo = options.releaseInfo ?? buildReleaseInfoFromEntry()

    this.disposers.push(
      this.pluginHost.extensionPoints.onChange(WEB_UI_EXTENSION_POINT, () => {
        this.pruneInactiveGrants()
      }),
      this.pluginHost.onGraphChange((event) => {
        this.pruneInactiveGrants()
        this.broadcast({
          type: 'plugin.graph_changed',
          pluginId: event.pluginId,
          state: event.state,
        })
      }),
    )
  }

  get release(): WebReleaseInfo {
    return this.releaseInfo
  }

  /** Updates the advertised release stamp (used by tests simulating server upgrades). */
  setReleaseInfo(next: WebReleaseInfo): void {
    this.releaseInfo = next
  }

  dispose(): void {
    for (const dispose of this.disposers.splice(0)) {
      void dispose()
    }
    this.eventListeners.clear()
    this.tokenToEntry.clear()
    this.grantKeyToToken.clear()
    this.pluginToTokens.clear()
  }

  subscribeEvents(listener: (event: AdminSseEvent) => void): Dispose {
    this.eventListeners.add(listener)
    return () => {
      this.eventListeners.delete(listener)
    }
  }

  emitConfigPatched(groups: readonly string[]): void {
    if (groups.length === 0) return
    this.broadcast({ type: 'config.patched', groups: [...groups] })
  }

  /** Pushes one throttled channel health update to the admin event stream. */
  emitChannelStatusChanged(channelId: string, health: ChannelHealthReport): void {
    this.broadcast({ type: 'channel.status_changed', channelId, health })
  }

  private broadcast(event: AdminSseEvent): void {
    for (const listener of [...this.eventListeners]) {
      try {
        listener(event)
      } catch {
        // One disconnected SSE subscriber must not break others.
      }
    }
  }

  private activeEntries() {
    return this.pluginHost.extensionPoints
      .listEntries(WEB_UI_EXTENSION_POINT)
      .filter((entry) => this.pluginHost.getStatus(entry.pluginId)?.state === 'active')
  }

  private revokeTokensForPlugin(pluginId: string): void {
    const tokens = this.pluginToTokens.get(pluginId)
    if (!tokens) return
    for (const token of tokens) {
      const grant = this.tokenToEntry.get(token)
      if (grant) this.grantKeyToToken.delete(grant.key)
      this.tokenToEntry.delete(token)
    }
    this.pluginToTokens.delete(pluginId)
  }

  private pruneInactiveGrants(): void {
    const validKeys = new Set<string>()
    for (const entry of this.activeEntries()) {
      const contrib = entry.contribution
      if (!contrib.clientBundle) continue
      const status = this.pluginHost.getStatus(entry.pluginId)
      if (!status || status.state !== 'active') continue
      const rev = computeBundleRev(
        status.version,
        contrib.clientBundle.entryFile,
        contrib.clientBundle.assetsDir,
      )
      for (const surface of ['admin', 'public'] as const) {
        if (surfaceMatches(contrib.surface, surface)) {
          validKeys.add(`${entry.pluginId}\0${surface}\0${contrib.id}\0${rev}`)
        }
      }
    }

    for (const [token, grant] of [...this.tokenToEntry.entries()]) {
      if (
        this.pluginHost.getStatus(grant.pluginId)?.state !== 'active' ||
        !validKeys.has(grant.key)
      ) {
        this.tokenToEntry.delete(token)
        this.grantKeyToToken.delete(grant.key)
        const set = this.pluginToTokens.get(grant.pluginId)
        if (set) {
          set.delete(token)
          if (set.size === 0) this.pluginToTokens.delete(grant.pluginId)
        }
      }
    }
  }

  private issueGrant(
    pluginId: string,
    surface: 'admin' | 'public',
    contributionId: string,
    rev: string,
    assetsDir: string,
  ): AssetGrant {
    const key = `${pluginId}\0${surface}\0${contributionId}\0${rev}`
    const existingToken = this.grantKeyToToken.get(key)
    if (existingToken) {
      const existing = this.tokenToEntry.get(existingToken)
      if (existing) return existing
    }
    const token = randomBytes(24).toString('base64url')
    const grant: AssetGrant = {
      token,
      key,
      pluginId,
      surface,
      rev,
      assetsDir: path.resolve(assetsDir),
    }
    this.tokenToEntry.set(token, grant)
    this.grantKeyToToken.set(key, token)
    let pluginTokens = this.pluginToTokens.get(pluginId)
    if (!pluginTokens) {
      pluginTokens = new Set()
      this.pluginToTokens.set(pluginId, pluginTokens)
    }
    pluginTokens.add(token)
    return grant
  }

  /**
   * Returns active standalone page entries keyed by slug. If two active plugins
   * claim the same slug, the deterministic first contribution wins (priority desc,
   * pluginId asc, key asc) and the duplicate is dropped.
   */
  private resolveStandalonePages(): Map<string, ResolvedStandaloneEntry> {
    const pages = new Map<string, ResolvedStandaloneEntry>()
    for (const entry of this.activeEntries()) {
      const page = entry.contribution.standalonePage
      if (!page || !isValidStandaloneSlug(page.slug)) continue
      if (pages.has(page.slug)) continue
      pages.set(page.slug, { pluginId: entry.pluginId, descriptor: page })
    }
    return pages
  }

  /**
   * Returns whether at least one active public-surface Tier 2 client bundle is
   * visible to `principal` (used to decide whether `/p/:slug/*` without a Tier 3
   * standalone owner should fall through to the host SPA for `PUBLIC_ROUTE_EP`).
   */
  hasPublicClientBundle(principal: WebPrincipalKind): boolean {
    const effectivePrincipal: WebPrincipalKind = principal === 'admin' ? 'anonymous' : principal
    for (const entry of this.activeEntries()) {
      const contrib = entry.contribution
      if (!surfaceMatches(contrib.surface, 'public')) continue
      const principals = contrib.principals ?? defaultPrincipalsFor(contrib.surface)
      if (!principals.includes(effectivePrincipal)) continue
      if (
        contrib.clientBundle &&
        contrib.clientBundle.webApiVersion === WEB_CONTRACTS_API_VERSION
      ) {
        return true
      }
    }
    return false
  }

  /** Throws `PluginHostError('duplicate_route', ...)` if a slug is already owned by another plugin. */
  assertStandaloneSlugAvailable(pluginId: string, slug: string): void {
    const existing = this.resolveStandalonePages().get(slug)
    if (existing && existing.pluginId !== pluginId) {
      throw new PluginHostError(
        'duplicate_route',
        `Standalone page slug "/p/${slug}" from "${pluginId}" conflicts with "${existing.pluginId}"`,
      )
    }
  }

  buildManifest(params: {
    readonly surface: 'admin' | 'public'
    readonly principal: WebPrincipalKind
  }): UiManifestResponse {
    this.pruneInactiveGrants()
    const effectivePrincipal: WebPrincipalKind =
      params.surface === 'public' && params.principal === 'admin' ? 'anonymous' : params.principal
    const plugins: UiManifestPluginEntry[] = []
    const standaloneBySlug = this.resolveStandalonePages()

    for (const entry of this.activeEntries()) {
      const contrib = entry.contribution
      if (!surfaceMatches(contrib.surface, params.surface)) continue
      const principals = contrib.principals ?? defaultPrincipalsFor(contrib.surface)
      if (!principals.includes(effectivePrincipal)) continue

      const status = this.pluginHost.getStatus(entry.pluginId)
      if (!status || status.state !== 'active') continue

      let rev = status.version
      let entryUrl: string | null = null
      let cssUrls: string[] = []
      let incompatible = false
      let error: string | undefined

      if (contrib.clientBundle) {
        const bundle = contrib.clientBundle
        rev = computeBundleRev(status.version, bundle.entryFile, bundle.assetsDir)
        if (bundle.webApiVersion !== WEB_CONTRACTS_API_VERSION) {
          incompatible = true
          error = `Plugin webApiVersion ${bundle.webApiVersion} does not match host version ${WEB_CONTRACTS_API_VERSION}`
          if (params.surface === 'public') continue
        } else if (
          this.webDevMode &&
          status.trustTier === 'builtin' &&
          bundle.devEntry &&
          bundle.devEntry.trim()
        ) {
          const slug = entry.pluginId.replace(/^builtin:/, '')
          entryUrl = `/__cw_dev_plugins/${encodeURIComponent(slug)}`
        } else {
          const assetsDir = path.resolve(bundle.assetsDir)
          const entryRel = path.relative(assetsDir, path.resolve(bundle.entryFile))
          if (!entryRel || entryRel.startsWith('..') || path.isAbsolute(entryRel)) {
            continue
          }
          const grant = this.issueGrant(entry.pluginId, params.surface, contrib.id, rev, assetsDir)
          const encodedEntry = entryRel
            .split(path.sep)
            .map((seg) => encodeURIComponent(seg))
            .join('/')
          entryUrl = `/api/plugin-assets/${grant.token}/${encodedEntry}`
          cssUrls = (bundle.cssFiles ?? [])
            .map((cssRel) => cssRel.replace(/\\/g, '/').replace(/^\/+/, ''))
            .filter((cssRel) => cssRel && !cssRel.split('/').includes('..'))
            .map((cssRel) => {
              const encodedCss = cssRel
                .split('/')
                .map((seg) => encodeURIComponent(seg))
                .join('/')
              return `/api/plugin-assets/${grant.token}/${encodedCss}`
            })
        }
      }

      const standalone =
        contrib.standalonePage &&
        standaloneBySlug.get(contrib.standalonePage.slug)?.pluginId === entry.pluginId
          ? contrib.standalonePage
          : undefined

      plugins.push({
        id: entry.pluginId,
        contributionId: contrib.id,
        version: status.version,
        trustTier: status.trustTier,
        displayName: status.displayName,
        surface: contrib.surface,
        principals,
        rev,
        entryUrl,
        cssUrls,
        ...(incompatible ? { incompatible: true } : {}),
        ...(error ? { error } : {}),
        ...(contrib.declarativeConfig ? { declarativeConfig: contrib.declarativeConfig } : {}),
        ...(contrib.channelMeta ? { channelMeta: contrib.channelMeta } : {}),
        ...(standalone
          ? {
              standalonePage: {
                slug: standalone.slug,
                href: `/p/${standalone.slug}`,
                principals: standalone.principals,
                ...(standalone.entryLink ? { entryLink: standalone.entryLink } : {}),
              },
            }
          : {}),
        ...(contrib.locales ? { locales: contrib.locales } : {}),
      })
    }

    return {
      webApiVersion: WEB_CONTRACTS_API_VERSION,
      surface: params.surface,
      principal: effectivePrincipal,
      release: this.releaseInfo,
      plugins,
    }
  }

  serveAsset(token: string, rawRelativePath: string): Response {
    this.pruneInactiveGrants()
    const grant = this.tokenToEntry.get(token)
    if (!grant) {
      return new Response('Not Found', { status: 404 })
    }
    if (this.pluginHost.getStatus(grant.pluginId)?.state !== 'active') {
      this.revokeTokensForPlugin(grant.pluginId)
      return new Response('Not Found', { status: 404 })
    }

    const target = resolveSafeAssetPath(grant.assetsDir, rawRelativePath)
    if (!target) {
      return new Response('Not Found', { status: 404 })
    }
    const ext = path.extname(target).toLowerCase()
    const contentType = TIER2_MIME_BY_EXT[ext]
    // Tier 2 forbids HTML assets to eliminate same-origin HTML XSS.
    if (!contentType) {
      return new Response('Not Found', { status: 404 })
    }

    const bytes = readFileSync(target)
    return new Response(new Uint8Array(bytes), {
      status: 200,
      headers: {
        'content-type': contentType,
        'content-length': String(bytes.byteLength),
        'cache-control': 'private, max-age=31536000, immutable',
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'no-referrer',
        ...(ext === '.svg' ? { 'content-security-policy': SVG_SANDBOX_CSP } : {}),
      },
    })
  }

  serveStandalonePage(
    slug: string,
    rawRelativePath: string,
    principal: WebPrincipalKind,
  ): Response | null {
    const entry = this.resolveStandalonePages().get(slug)
    if (!entry) return null
    const page = entry.descriptor
    if (!page.principals.includes(principal)) {
      const onlyAdmin = page.principals.every((p) => p === 'admin')
      return onlyAdmin
        ? new Response('Not Found', { status: 404 })
        : new Response('Forbidden', { status: 403 })
    }

    const rootDir = path.resolve(page.rootDir)
    const csp = normalizeStandaloneCsp(page.csp)
    const stripped = rawRelativePath.replace(/^\/+/, '')

    if (stripped) {
      // Reject traversal or malformed encodings explicitly instead of falling back to index.html.
      if (hasUnsafePathSyntax(stripped)) {
        return new Response('Not Found', { status: 404 })
      }
      const target = resolveSafeAssetPath(rootDir, stripped)
      if (target) {
        const ext = path.extname(target).toLowerCase()
        const contentType = TIER3_MIME_BY_EXT[ext]
        if (!contentType) return new Response('Not Found', { status: 404 })
        const bytes = readFileSync(target)
        const isHtml = ext === '.html' || ext === '.htm'
        const isSvg = ext === '.svg'
        return new Response(new Uint8Array(bytes), {
          status: 200,
          headers: {
            'content-type': contentType,
            'content-length': String(bytes.byteLength),
            'cache-control': isHtml ? 'no-cache' : 'private, max-age=3600',
            'x-content-type-options': 'nosniff',
            'referrer-policy': 'no-referrer',
            ...(isHtml
              ? { 'content-security-policy': csp }
              : isSvg
                ? { 'content-security-policy': SVG_SANDBOX_CSP }
                : {}),
          },
        })
      }
      // Missing static file with an extension should 404 instead of returning HTML.
      if (path.extname(stripped)) {
        return new Response('Not Found', { status: 404 })
      }
    }

    const indexPath = resolveSafeAssetPath(rootDir, 'index.html')
    if (!indexPath) {
      return new Response('Not Found', { status: 404 })
    }
    const html = readFileSync(indexPath)
    return new Response(new Uint8Array(html), {
      status: 200,
      headers: {
        'content-type': 'text/html; charset=utf-8',
        'content-length': String(html.byteLength),
        'cache-control': 'no-cache',
        'content-security-policy': csp,
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'no-referrer',
      },
    })
  }
}
