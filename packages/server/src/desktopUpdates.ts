import { createHash, randomBytes } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { getLogger } from '@coworker/core'
import { tr } from '@coworker/i18n'
import type { CommunicateRegistration, StreamHub } from './streamHub.js'

const log = getLogger('server.desktopUpdates')

export const PRODUCT_NAME = 'CoWorker.Desktop'
export const CHECKSUM_FILENAME = 'SHA256SUMS.txt'
const RELEASE_FILENAME = 'release.json'
const LATEST_FILENAME = 'latest.json'
const SYNC_STATE_FILENAME = 'state.json'

const SAFE_FILENAME_RE = /^[A-Za-z0-9_.+@()-]+$/
const SANITIZE_FILENAME_RE = /[^A-Za-z0-9_.+@()-]+/g
const PLATFORM_RE = /^(windows|linux|darwin)-(x86_64|i686|aarch64|armv7)$/
const SHA256_RE = /^[0-9a-fA-F]{64}$/
const REPOSITORY_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}\/[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/
const CORE_IDENTIFIER = '(?:0|[1-9]\\d*)'
const PRERELEASE_IDENTIFIER = '(?:0|[1-9]\\d*|\\d*[A-Za-z-][0-9A-Za-z-]*)'
const SEMVER_RE = new RegExp(
  `^(v)?(${CORE_IDENTIFIER})\\.(${CORE_IDENTIFIER})\\.(${CORE_IDENTIFIER})(?:-(${PRERELEASE_IDENTIFIER}(?:\\.${PRERELEASE_IDENTIFIER})*))?(?:\\+([0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*))?$`,
)

const ARCH_FILENAME_ALIASES: Record<string, readonly string[]> = {
  x86_64: ['x86_64', 'x64', 'amd64', 'intel'],
  aarch64: ['aarch64', 'arm64', 'apple-silicon', 'applesilicon'],
  i686: ['i686', 'x86'],
  armv7: ['armv7', 'armhf'],
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])
const USER_AGENT = 'coworker-desktop-update-sync'
const CHECKSUM_MAX_BYTES = 256 * 1024
const SIGNATURE_MAX_BYTES = 64 * 1024
const RELEASE_LIST_MAX_BYTES = 8 * 1024 * 1024
const MANIFEST_MAX_BYTES = 2 * 1024 * 1024
const ERROR_RESPONSE_MAX_BYTES = 64 * 1024

export class DesktopReleaseStoreError extends Error {
  constructor(message: string) {
    super(message)
    this.name = this.constructor.name
  }
}
export class ReleaseNotFoundError extends DesktopReleaseStoreError {}
export class ReleaseExistsError extends DesktopReleaseStoreError {}
export class InvalidReleaseDataError extends DesktopReleaseStoreError {}
export class UnsafePathError extends DesktopReleaseStoreError {}

class RateLimitError extends Error {
  constructor(
    message: string,
    readonly rateLimit: RateLimitInfo,
    readonly statusCode?: number,
  ) {
    super(message)
    this.name = 'RateLimitError'
  }
}

class DownloadInterruptedError extends Error {
  constructor(message = 'desktop release download was interrupted') {
    super(message)
    this.name = 'DownloadInterruptedError'
  }
}

export interface ParsedSemVer {
  major: number
  minor: number
  patch: number
  prerelease: string[]
  build: string[]
  rawNormalized: string
}

export function parseSemVer(value: string): ParsedSemVer {
  if (typeof value !== 'string') {
    throw new InvalidReleaseDataError('semantic version must be a string')
  }
  const m = SEMVER_RE.exec(value)
  if (!m) {
    throw new InvalidReleaseDataError(
      `invalid Semantic Version 2.0 value: ${JSON.stringify(value)}`,
    )
  }
  const major = Number(m[2])
  const minor = Number(m[3])
  const patch = Number(m[4])
  const prerelease = m[5] ? m[5].split('.') : []
  const build = m[6] ? m[6].split('.') : []
  let rawNormalized = `${major}.${minor}.${patch}`
  if (prerelease.length > 0) rawNormalized += `-${prerelease.join('.')}`
  if (build.length > 0) rawNormalized += `+${build.join('.')}`
  return { major, minor, patch, prerelease, build, rawNormalized }
}

function comparePrerelease(left: readonly string[], right: readonly string[]): number {
  if (left.length === 0 && right.length === 0) return 0
  if (left.length === 0) return 1
  if (right.length === 0) return -1
  const len = Math.min(left.length, right.length)
  for (let i = 0; i < len; i += 1) {
    const a = left[i]!
    const b = right[i]!
    if (a === b) continue
    const aNum = /^\d+$/.test(a)
    const bNum = /^\d+$/.test(b)
    if (aNum && bNum) return Number(a) < Number(b) ? -1 : 1
    if (aNum !== bNum) return aNum ? -1 : 1
    return a < b ? -1 : 1
  }
  return left.length === right.length ? 0 : left.length < right.length ? -1 : 1
}

export function compareSemVer(a: ParsedSemVer, b: ParsedSemVer): number {
  if (a.major !== b.major) return a.major < b.major ? -1 : 1
  if (a.minor !== b.minor) return a.minor < b.minor ? -1 : 1
  if (a.patch !== b.patch) return a.patch < b.patch ? -1 : 1
  return comparePrerelease(a.prerelease, b.prerelease)
}

export function normalizeVersion(value: string): string {
  try {
    return parseSemVer(value).rawNormalized
  } catch (err) {
    throw new UnsafePathError(err instanceof Error ? err.message : String(err))
  }
}

export function isNewerVersion(candidate: string, current: string): boolean {
  let cand: ParsedSemVer
  try {
    cand = parseSemVer(candidate)
  } catch {
    return false
  }
  try {
    const curr = parseSemVer(current)
    return compareSemVer(cand, curr) > 0
  } catch {
    return true
  }
}

export interface CanonicalAssetSpec {
  suffix: string
  platform: string
  kind: 'updater' | 'installer'
  signatureSuffix?: string
}

export const CANONICAL_ASSET_SPECS: readonly CanonicalAssetSpec[] = [
  {
    suffix: '_x64-setup.exe',
    platform: 'windows-x86_64',
    kind: 'updater',
    signatureSuffix: '_x64-setup.exe.sig',
  },
  { suffix: '_aarch64.dmg', platform: 'darwin-aarch64', kind: 'installer' },
  {
    suffix: '_aarch64.app.tar.gz',
    platform: 'darwin-aarch64',
    kind: 'updater',
    signatureSuffix: '_aarch64.app.tar.gz.sig',
  },
  { suffix: '_x64.dmg', platform: 'darwin-x86_64', kind: 'installer' },
  {
    suffix: '_x64.app.tar.gz',
    platform: 'darwin-x86_64',
    kind: 'updater',
    signatureSuffix: '_x64.app.tar.gz.sig',
  },
  {
    suffix: '_amd64.AppImage',
    platform: 'linux-x86_64',
    kind: 'updater',
    signatureSuffix: '_amd64.AppImage.sig',
  },
  { suffix: '_amd64.deb', platform: 'linux-x86_64', kind: 'installer' },
]

export function canonicalAssetFilename(spec: CanonicalAssetSpec, version: string): string {
  return `${PRODUCT_NAME}_${normalizeVersion(version)}${spec.suffix}`
}

export function canonicalSignatureFilename(
  spec: CanonicalAssetSpec,
  version: string,
): string | null {
  if (!spec.signatureSuffix) return null
  return `${PRODUCT_NAME}_${normalizeVersion(version)}${spec.signatureSuffix}`
}

export function canonicalAssetNames(version: string): Set<string> {
  const names = new Set<string>([CHECKSUM_FILENAME])
  const norm = normalizeVersion(version)
  for (const spec of CANONICAL_ASSET_SPECS) {
    names.add(canonicalAssetFilename(spec, norm))
    const sig = canonicalSignatureFilename(spec, norm)
    if (sig) names.add(sig)
  }
  return names
}

export function validateFilename(filename: string): string {
  if (typeof filename !== 'string' || !filename) {
    throw new UnsafePathError('asset filename must not be empty')
  }
  if (filename !== path.basename(filename) || filename.includes('/') || filename.includes('\\')) {
    throw new UnsafePathError('asset filename must be a single path component')
  }
  if (
    filename === '.' ||
    filename === '..' ||
    filename.replace(/^[ .]+|[ .]+$/g, '') !== filename
  ) {
    throw new UnsafePathError('asset filename has unsafe leading or trailing characters')
  }
  if (!SAFE_FILENAME_RE.test(filename)) {
    throw new UnsafePathError('asset filename contains unsupported characters')
  }
  return filename
}

export function sanitizeFilename(filename: string): string {
  const leaf =
    filename
      .replace(/\\/g, '/')
      .split('/')
      .pop()
      ?.replace(/^[ .]+|[ .]+$/g, '') ?? ''
  const safe = leaf.replace(SANITIZE_FILENAME_RE, '-').replace(/^[ .-]+|[ .-]+$/g, '')
  if (!safe) throw new UnsafePathError('asset filename must not be empty')
  return validateFilename(safe)
}

export function storedAssetFilename(filename: string, platform: string, kind: string): string {
  if (!PLATFORM_RE.test(platform)) {
    throw new InvalidReleaseDataError(`invalid desktop platform: ${platform}`)
  }
  if (kind !== 'updater' && kind !== 'installer') {
    throw new InvalidReleaseDataError(`invalid desktop asset kind: ${kind}`)
  }
  const safe = sanitizeFilename(filename)
  if (kind === 'updater' && platform.startsWith('darwin-')) {
    const arch = platform.split('-', 2)[1] ?? ''
    const compact = safe.toLowerCase().replace(/[^a-z0-9]+/g, '')
    const aliases = ARCH_FILENAME_ALIASES[arch] ?? [arch]
    const mentionsArch = aliases.some((alias) =>
      compact.includes(alias.toLowerCase().replace(/[^a-z0-9]+/g, '')),
    )
    if (!mentionsArch) {
      return sanitizeFilename(`${platform}-${safe}`)
    }
  }
  return safe
}

export function parseSha256Sums(
  content: string,
  version: string,
  expectedNames?: Set<string>,
): Record<string, string> {
  const expected =
    expectedNames ??
    (() => {
      const s = canonicalAssetNames(version)
      s.delete(CHECKSUM_FILENAME)
      return s
    })()
  if (!content.endsWith('\n')) {
    throw new InvalidReleaseDataError('SHA256SUMS.txt must end with a newline')
  }
  const lines = content.slice(0, -1).split(/\r?\n/)
  const checksums: Record<string, string> = {}
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!
    const sepIdx = line.indexOf('  ')
    if (sepIdx < 0) {
      throw new InvalidReleaseDataError(
        `invalid SHA256SUMS.txt line ${i + 1}: expected two-space separator`,
      )
    }
    const digest = line.slice(0, sepIdx)
    const filename = line.slice(sepIdx + 2)
    if (!SHA256_RE.test(digest)) {
      throw new InvalidReleaseDataError(`invalid SHA-256 digest on line ${i + 1}`)
    }
    if (filename !== path.basename(filename) || filename.includes('/') || filename.includes('\\')) {
      throw new InvalidReleaseDataError(`unsafe checksum filename on line ${i + 1}`)
    }
    if (filename in checksums) {
      throw new InvalidReleaseDataError(`duplicate checksum entry: ${filename}`)
    }
    checksums[filename] = digest.toLowerCase()
  }
  const missing = [...expected].filter((name) => !(name in checksums)).sort()
  const unexpected = Object.keys(checksums)
    .filter((name) => !expected.has(name))
    .sort()
  if (missing.length > 0 || unexpected.length > 0) {
    const details: string[] = []
    if (missing.length > 0) details.push(`missing: ${missing.join(', ')}`)
    if (unexpected.length > 0) details.push(`unexpected: ${unexpected.join(', ')}`)
    throw new InvalidReleaseDataError(`checksum manifest mismatch (${details.join('; ')})`)
  }
  return checksums
}

function atomicWriteBytes(filePath: string, content: Uint8Array): void {
  const dir = path.dirname(filePath)
  mkdirSync(dir, { recursive: true })
  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.${randomBytes(6).toString('hex')}.tmp`,
  )
  try {
    writeFileSync(tmpPath, content)
    renameSync(tmpPath, filePath)
  } catch (err) {
    rmSync(tmpPath, { force: true })
    throw err
  }
}

function writeJsonAtomic(filePath: string, data: unknown): void {
  atomicWriteBytes(filePath, Buffer.from(JSON.stringify(data, null, 2) + '\n', 'utf8'))
}

function readJsonObject(filePath: string): Record<string, unknown> {
  if (!existsSync(filePath)) {
    throw new ReleaseNotFoundError(`file does not exist: ${filePath}`)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(filePath, 'utf8'))
  } catch (err) {
    throw new InvalidReleaseDataError(
      `invalid JSON file ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
    )
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new InvalidReleaseDataError(`JSON root must be an object: ${filePath}`)
  }
  return parsed as Record<string, unknown>
}

export interface DesktopAssetRecord {
  file: string
  signature?: string
  signature_file?: string
  kind: 'updater' | 'installer'
  size: number
  sha256: string
  uploaded_at: string
}

export interface DesktopReleaseRecord extends Record<string, unknown> {
  version: string
  notes: string
  pub_date: string
  published: boolean
  created_at?: string
  updated_at?: string
  platforms: Record<string, DesktopAssetRecord>
  installers: Record<string, DesktopAssetRecord>
  source?: Record<string, unknown> | null
}

export interface DesktopLatestRecord {
  version: string
  notes: string
  pub_date: string
  platforms: Record<string, { file: string; signature: string; url?: string }>
}

export interface SyncSourceSummary {
  source_id: string
  name: string
  provider: string
  endpoint: string
  target: string
  options: Record<string, boolean | number | string>
}

export type SyncOutcome =
  | 'idle'
  | 'running'
  | 'succeeded'
  | 'not_modified'
  | 'no_updates'
  | 'conflict'
  | 'rate_limited'
  | 'failed'
  | 'interrupted'

export type SyncReadiness = 'disabled' | 'unconfigured' | 'ready' | 'reconfiguring' | 'config_error'

export interface RateLimitInfo {
  limit: number | null
  remaining: number | null
  reset_at: string | null
  retry_after_seconds: number | null
}

export interface SyncStatus {
  enabled: boolean
  ready: boolean
  readiness: SyncReadiness
  source: SyncSourceSummary | null
  outcome: SyncOutcome
  etag: string | null
  run_id: string | null
  trigger: 'manual' | 'scheduled' | null
  phase: string
  version: string | null
  asset: string | null
  bytes_downloaded: number
  bytes_total: number
  requested_at: string | null
  started_at: string | null
  finished_at: string | null
  next_run_at: string | null
  last_success_at: string | null
  last_error: string
  checked_releases: number
  imported_versions: string[]
  skipped_releases: string[]
  rate_limit?: RateLimitInfo
}

function defaultSyncStatus(): SyncStatus {
  return {
    enabled: false,
    ready: false,
    readiness: 'disabled',
    source: null,
    outcome: 'idle',
    etag: null,
    run_id: null,
    trigger: null,
    phase: 'idle',
    version: null,
    asset: null,
    bytes_downloaded: 0,
    bytes_total: 0,
    requested_at: null,
    started_at: null,
    finished_at: null,
    next_run_at: null,
    last_success_at: null,
    last_error: '',
    checked_releases: 0,
    imported_versions: [],
    skipped_releases: [],
  }
}

function syncSourceSummaryEqual(a: SyncSourceSummary | null, b: SyncSourceSummary | null): boolean {
  return JSON.stringify(a) === JSON.stringify(b)
}

export class ReleaseStaging {
  readonly path: string
  readonly assetsPath: string
  committed = false
  private entered = false

  constructor(
    private readonly store: DesktopReleaseStore,
    readonly version: string,
  ) {
    this.path = path.join(store.stagingRoot, `${version}-${randomBytes(8).toString('hex')}`)
    this.assetsPath = path.join(this.path, 'assets')
  }

  enter(): this {
    if (this.entered) throw new DesktopReleaseStoreError('staging area cannot be entered twice')
    mkdirSync(this.assetsPath, { recursive: true })
    this.entered = true
    return this
  }

  cleanup(): void {
    if (!this.committed) {
      rmSync(this.path, { recursive: true, force: true })
    }
  }

  assetPath(filename: string): string {
    if (!this.entered) throw new DesktopReleaseStoreError('staging area has not been entered')
    const safe = validateFilename(filename)
    const root = path.resolve(this.assetsPath)
    const dest = path.resolve(root, safe)
    if (path.dirname(dest) !== root) {
      throw new UnsafePathError('staged asset path escapes the assets directory')
    }
    return dest
  }

  async commit(release: Record<string, unknown>): Promise<DesktopReleaseRecord> {
    if (!this.entered) throw new DesktopReleaseStoreError('staging area has not been entered')
    return await this.store._commitStaging(this, release)
  }
}

export class DesktopReleaseStore {
  readonly root: string
  readonly releasesRoot: string
  readonly stagingRoot: string
  readonly syncRoot: string
  private lockChain: Promise<unknown> = Promise.resolve()

  constructor(root: string) {
    this.root = root
    this.releasesRoot = path.join(root, 'releases')
    this.stagingRoot = path.join(root, '.staging')
    this.syncRoot = path.join(root, 'sync')
  }

  get latestPath(): string {
    return path.join(this.root, LATEST_FILENAME)
  }

  get syncStatePath(): string {
    return path.join(this.syncRoot, SYNC_STATE_FILENAME)
  }

  private withLock<T>(fn: () => Promise<T> | T): Promise<T> {
    const next = this.lockChain.then(fn, fn)
    this.lockChain = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }

  releaseDir(version: string): string {
    const base = path.resolve(this.releasesRoot)
    const dest = path.resolve(base, normalizeVersion(version))
    if (path.dirname(dest) !== base) {
      throw new UnsafePathError('release path escapes the releases directory')
    }
    return dest
  }

  releasePath(version: string): string {
    return path.join(this.releaseDir(version), RELEASE_FILENAME)
  }

  assetsDir(version: string): string {
    const release = this.releaseDir(version)
    const dest = path.join(release, 'assets')
    if (path.dirname(path.resolve(dest)) !== path.resolve(release)) {
      throw new UnsafePathError('assets path escapes the release directory')
    }
    return dest
  }

  assetPath(version: string, filename: string): string {
    const safe = validateFilename(filename)
    const root = path.resolve(this.assetsDir(version))
    const dest = path.resolve(root, safe)
    if (path.dirname(dest) !== root) {
      throw new UnsafePathError('asset path escapes the release assets directory')
    }
    return dest
  }

  async createRelease(
    version: string,
    opts: { notes?: string; pub_date?: string } = {},
  ): Promise<DesktopReleaseRecord> {
    const normalized = normalizeVersion(version)
    const now = new Date().toISOString()
    const release: DesktopReleaseRecord = {
      version: normalized,
      notes: opts.notes ?? '',
      pub_date: opts.pub_date ?? '',
      published: false,
      created_at: now,
      updated_at: now,
      platforms: {},
      installers: {},
    }
    return await this.withLock(() => {
      const target = this.releasePath(normalized)
      if (existsSync(target)) {
        throw new ReleaseExistsError(`release already exists: ${normalized}`)
      }
      writeJsonAtomic(target, release)
      return release
    })
  }

  async listReleases(): Promise<DesktopReleaseRecord[]> {
    return await this.withLock(() => {
      if (!existsSync(this.releasesRoot)) return []
      const entries: Array<{ semver: ParsedSemVer; data: DesktopReleaseRecord }> = []
      for (const dirent of readdirSync(this.releasesRoot, { withFileTypes: true })) {
        if (!dirent.isDirectory()) continue
        const filePath = path.join(this.releasesRoot, dirent.name, RELEASE_FILENAME)
        if (!existsSync(filePath)) continue
        try {
          const semver = parseSemVer(dirent.name)
          const data = readJsonObject(filePath) as DesktopReleaseRecord
          entries.push({ semver, data })
        } catch {
          continue
        }
      }
      entries.sort((a, b) => compareSemVer(b.semver, a.semver))
      return entries.map((e) => e.data)
    })
  }

  async readRelease(version: string): Promise<DesktopReleaseRecord> {
    return await this.withLock(
      () => readJsonObject(this.releasePath(version)) as DesktopReleaseRecord,
    )
  }

  async readReleaseOrNone(version: string): Promise<DesktopReleaseRecord | null> {
    return await this.withLock(() => {
      const p = this.releasePath(version)
      return existsSync(p) ? (readJsonObject(p) as DesktopReleaseRecord) : null
    })
  }

  async readReleaseAndLatest(
    version: string,
  ): Promise<[DesktopReleaseRecord | null, DesktopLatestRecord | null]> {
    return await this.withLock(() => {
      const p = this.releasePath(version)
      const release = existsSync(p) ? (readJsonObject(p) as DesktopReleaseRecord) : null
      const latest = existsSync(this.latestPath)
        ? (readJsonObject(this.latestPath) as unknown as DesktopLatestRecord)
        : null
      return [release, latest]
    })
  }

  async readLatest(): Promise<DesktopLatestRecord | null> {
    return await this.withLock(() =>
      existsSync(this.latestPath)
        ? (readJsonObject(this.latestPath) as unknown as DesktopLatestRecord)
        : null,
    )
  }

  async uploadAsset(
    version: string,
    opts: {
      platform: string
      signature: string
      kind: string
      filename: string
      content: Uint8Array
    },
  ): Promise<DesktopReleaseRecord> {
    const normalized = normalizeVersion(version)
    const storedName = storedAssetFilename(opts.filename, opts.platform, opts.kind)
    const sig = opts.signature.trim()
    if (opts.kind === 'updater' && !sig) {
      throw new InvalidReleaseDataError('updater assets require a signature')
    }
    if (opts.content.byteLength === 0) {
      throw new InvalidReleaseDataError('release asset must not be empty')
    }
    const sha256 = createHash('sha256').update(opts.content).digest('hex')
    return await this.withLock(() => {
      const rPath = this.releasePath(normalized)
      const release = readJsonObject(rPath) as DesktopReleaseRecord
      const dest = this.assetPath(normalized, storedName)
      atomicWriteBytes(dest, opts.content)
      const collectionName = opts.kind === 'updater' ? 'platforms' : 'installers'
      const rawCollection = release[collectionName]
      if (
        rawCollection !== undefined &&
        (!rawCollection || typeof rawCollection !== 'object' || Array.isArray(rawCollection))
      ) {
        throw new InvalidReleaseDataError(`${collectionName} must be an object`)
      }
      const collection = (rawCollection ?? {}) as Record<string, DesktopAssetRecord>
      const now = new Date().toISOString()
      collection[opts.platform] = {
        file: storedName,
        signature: sig,
        kind: opts.kind as 'updater' | 'installer',
        size: opts.content.byteLength,
        sha256,
        uploaded_at: now,
      }
      release[collectionName] = collection
      release.updated_at = now
      writeJsonAtomic(rPath, release)
      return release
    })
  }

  async assetSha256(version: string, filename: string): Promise<string> {
    const normalized = normalizeVersion(version)
    const safe = validateFilename(filename)
    const { assetFile, existing } = await this.withLock(() => {
      const release = readJsonObject(this.releasePath(normalized))
      for (const colName of ['platforms', 'installers'] as const) {
        const col = release[colName]
        if (!col || typeof col !== 'object' || Array.isArray(col)) continue
        for (const asset of Object.values(col as Record<string, unknown>)) {
          if (asset && typeof asset === 'object' && !Array.isArray(asset)) {
            const rec = asset as Record<string, unknown>
            if (rec['file'] === safe) {
              const sha = String(rec['sha256'] ?? '').toLowerCase()
              if (SHA256_RE.test(sha)) {
                return { assetFile: '', existing: sha }
              }
            }
          }
        }
      }
      const p = this.assetPath(normalized, safe)
      if (!existsSync(p)) throw new ReleaseNotFoundError(`file does not exist: ${p}`)
      return { assetFile: p, existing: '' }
    })
    if (existing) return existing
    const digest = createHash('sha256').update(readFileSync(assetFile)).digest('hex')
    await this.withLock(() => {
      const release = readJsonObject(this.releasePath(normalized)) as DesktopReleaseRecord
      let changed = false
      for (const colName of ['platforms', 'installers'] as const) {
        const col = release[colName]
        if (!col || typeof col !== 'object' || Array.isArray(col)) continue
        for (const asset of Object.values(col)) {
          if (asset && asset.file === safe) {
            asset.sha256 = digest
            changed = true
          }
        }
      }
      if (changed) {
        release.updated_at = new Date().toISOString()
        writeJsonAtomic(this.releasePath(normalized), release)
      }
    })
    return digest
  }

  async publishRelease(
    version: string,
    platforms?: readonly string[] | null,
  ): Promise<{ release: DesktopReleaseRecord; latest: DesktopLatestRecord }> {
    const normalized = normalizeVersion(version)
    return await this.withLock(() => {
      const rPath = this.releasePath(normalized)
      const release = readJsonObject(rPath) as DesktopReleaseRecord
      const platformMap = release.platforms
      if (!platformMap || typeof platformMap !== 'object' || Array.isArray(platformMap)) {
        throw new InvalidReleaseDataError('platforms must be an object')
      }
      const selected = platforms ? [...platforms] : Object.keys(platformMap).sort()
      if (selected.length === 0) {
        throw new InvalidReleaseDataError('release has no updater platforms')
      }
      let publishPlatforms = [...selected]
      if (platforms && existsSync(this.latestPath)) {
        const curLatest = readJsonObject(this.latestPath) as unknown as DesktopLatestRecord
        if (String(curLatest.version || '') === normalized && curLatest.platforms) {
          const selectedSet = new Set(selected)
          const preserved = Object.keys(curLatest.platforms)
            .filter((p) => !selectedSet.has(p) && p in platformMap)
            .sort()
          publishPlatforms = [...preserved, ...publishPlatforms]
        }
      }
      const latestPlatforms: Record<string, { file: string; signature: string }> = {}
      for (const platform of publishPlatforms) {
        if (!PLATFORM_RE.test(platform)) {
          throw new InvalidReleaseDataError(`invalid desktop platform: ${platform}`)
        }
        const asset = platformMap[platform]
        if (!asset || typeof asset !== 'object') {
          throw new InvalidReleaseDataError(`updater asset is missing for ${platform}`)
        }
        const filename = String(asset.file ?? '')
        const signature = String(asset.signature ?? '').trim()
        if (!filename || !existsSync(this.assetPath(normalized, filename))) {
          throw new InvalidReleaseDataError(`updater file is missing for ${platform}`)
        }
        if (!signature) {
          throw new InvalidReleaseDataError(`updater signature is missing for ${platform}`)
        }
        latestPlatforms[platform] = { file: filename, signature }
      }
      const now = new Date().toISOString()
      const latest: DesktopLatestRecord = {
        version: normalized,
        notes: String(release.notes ?? ''),
        pub_date: String(release.pub_date || now),
        platforms: latestPlatforms,
      }
      release.published = true
      release.updated_at = now
      writeJsonAtomic(rPath, release)
      writeJsonAtomic(this.latestPath, latest)
      return { release, latest }
    })
  }

  async readSyncState(): Promise<SyncStatus> {
    return await this.withLock(() => {
      if (!existsSync(this.syncStatePath)) return defaultSyncStatus()
      const raw = readJsonObject(this.syncStatePath)
      return { ...defaultSyncStatus(), ...(raw as Partial<SyncStatus>) }
    })
  }

  async writeSyncState(status: SyncStatus): Promise<SyncStatus> {
    return await this.withLock(() => {
      writeJsonAtomic(this.syncStatePath, status)
      return status
    })
  }

  async cleanupStaging(): Promise<number> {
    return await this.withLock(() => {
      if (!existsSync(this.stagingRoot)) return 0
      let removed = 0
      for (const entry of readdirSync(this.stagingRoot)) {
        rmSync(path.join(this.stagingRoot, entry), { recursive: true, force: true })
        removed += 1
      }
      return removed
    })
  }

  staging(version: string): ReleaseStaging {
    return new ReleaseStaging(this, normalizeVersion(version))
  }

  async _commitStaging(
    staging: ReleaseStaging,
    release: Record<string, unknown>,
  ): Promise<DesktopReleaseRecord> {
    if (staging.committed) {
      throw new DesktopReleaseStoreError('staging area was already committed')
    }
    const normalized = staging.version
    const now = new Date().toISOString()
    const payload: DesktopReleaseRecord = {
      ...(release as DesktopReleaseRecord),
      version: normalized,
      notes: String(release['notes'] ?? ''),
      pub_date: String(release['pub_date'] ?? now),
      published: false,
      platforms: (release['platforms'] as Record<string, DesktopAssetRecord> | undefined) ?? {},
      installers: (release['installers'] as Record<string, DesktopAssetRecord> | undefined) ?? {},
      created_at: String(release['created_at'] ?? now),
      updated_at: now,
    }
    const assetsRoot = path.join(staging.path, 'assets')
    for (const colName of ['platforms', 'installers'] as const) {
      const col = payload[colName]
      for (const [platform, asset] of Object.entries(col)) {
        if (!asset || typeof asset.file !== 'string') {
          throw new InvalidReleaseDataError(`asset file is missing for ${platform}`)
        }
        const safe = validateFilename(asset.file)
        if (!existsSync(path.join(assetsRoot, safe))) {
          throw new InvalidReleaseDataError(`staged asset is missing: ${safe}`)
        }
      }
    }
    writeJsonAtomic(path.join(staging.path, RELEASE_FILENAME), payload)
    await this.withLock(() => {
      const dest = this.releaseDir(normalized)
      if (existsSync(dest)) {
        throw new ReleaseExistsError(`release already exists: ${normalized}`)
      }
      mkdirSync(path.dirname(dest), { recursive: true })
      renameSync(staging.path, dest)
      staging.committed = true
    })
    return payload
  }
}

export interface ProviderMetadata {
  type: 'github' | 'coworker'
  label: string
  token_secret_field: 'token'
}

export function providerMetadata(): ProviderMetadata[] {
  return [
    { type: 'github', label: 'GitHub Releases', token_secret_field: 'token' },
    { type: 'coworker', label: 'Coworker Feed', token_secret_field: 'token' },
  ]
}

export interface GitHubSourceSpec {
  id: string
  name: string
  type: 'github'
  api_base_url: string
  repository: string
  token: string
  include_drafts: boolean
  include_prereleases: boolean
  auto_publish: boolean
}

export interface CoworkerSourceSpec {
  id: string
  name: string
  type: 'coworker'
  base_url: string
  token: string
  include_prereleases: boolean
  auto_publish: boolean
}

export type DesktopUpdateSourceSpec = GitHubSourceSpec | CoworkerSourceSpec

export interface EffectiveDesktopUpdatesConfig {
  dir: string
  admin_token: string
  feed_token: string
  sync_sources: DesktopUpdateSourceSpec[]
  sync_active_source: string | null
  sync_interval_seconds: number
  sync_on_start: boolean
  sync_max_asset_bytes: number
  sync_max_run_bytes: number
}

function asRec(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
}

export function parseDesktopUpdatesConfig(
  section: unknown,
  fallbackDir: string,
): EffectiveDesktopUpdatesConfig {
  const rec = asRec(section)
  const dir = typeof rec['dir'] === 'string' && rec['dir'].trim() ? rec['dir'].trim() : fallbackDir
  const adminToken = typeof rec['admin_token'] === 'string' ? rec['admin_token'].trim() : ''
  const feedToken = typeof rec['feed_token'] === 'string' ? rec['feed_token'].trim() : ''
  const syncIntervalSeconds =
    typeof rec['sync_interval_seconds'] === 'number' &&
    Number.isFinite(rec['sync_interval_seconds']) &&
    rec['sync_interval_seconds'] > 0
      ? rec['sync_interval_seconds']
      : 6 * 3600
  const syncOnStart = typeof rec['sync_on_start'] === 'boolean' ? rec['sync_on_start'] : true
  const maxAsset =
    typeof rec['sync_max_asset_bytes'] === 'number' &&
    Number.isFinite(rec['sync_max_asset_bytes']) &&
    rec['sync_max_asset_bytes'] > 0
      ? Math.trunc(rec['sync_max_asset_bytes'])
      : 2 * 1024 * 1024 * 1024
  const maxRunRaw =
    typeof rec['sync_max_run_bytes'] === 'number' &&
    Number.isFinite(rec['sync_max_run_bytes']) &&
    rec['sync_max_run_bytes'] > 0
      ? Math.trunc(rec['sync_max_run_bytes'])
      : 4 * 1024 * 1024 * 1024
  const maxRun = Math.max(maxAsset, maxRunRaw)

  const sources: DesktopUpdateSourceSpec[] = []
  if (Array.isArray(rec['sync_sources'])) {
    for (const rawSrc of rec['sync_sources']) {
      const s = asRec(rawSrc)
      const id = String(s['id'] ?? '').trim()
      const name = String(s['name'] ?? '').trim()
      const type = String(s['type'] ?? 'github')
        .trim()
        .toLowerCase()
      const token = typeof s['token'] === 'string' ? s['token'].trim() : ''
      const includePrereleases = Boolean(s['include_prereleases'])
      const autoPublish = Boolean(s['auto_publish'])
      if (!id) continue
      if (type === 'coworker') {
        sources.push({
          id,
          name: name || 'Coworker Feed',
          type: 'coworker',
          base_url: String(s['base_url'] ?? '')
            .trim()
            .replace(/\/+$/, ''),
          token,
          include_prereleases: includePrereleases,
          auto_publish: autoPublish,
        })
      } else {
        sources.push({
          id,
          name: name || 'GitHub Releases',
          type: 'github',
          api_base_url:
            String(s['api_base_url'] ?? 'https://api.github.com')
              .trim()
              .replace(/\/+$/, '') || 'https://api.github.com',
          repository: String(s['repository'] ?? '').trim(),
          token,
          include_drafts: Boolean(s['include_drafts']),
          include_prereleases: includePrereleases,
          auto_publish: autoPublish,
        })
      }
    }
  }

  const rawActive =
    typeof rec['sync_active_source'] === 'string' && rec['sync_active_source'].trim()
      ? rec['sync_active_source'].trim()
      : null
  return {
    dir,
    admin_token: adminToken,
    feed_token: feedToken,
    sync_sources: sources,
    sync_active_source: rawActive,
    sync_interval_seconds: syncIntervalSeconds,
    sync_on_start: syncOnStart,
    sync_max_asset_bytes: maxAsset,
    sync_max_run_bytes: maxRun,
  }
}

export function activeSyncSource(
  cfg: EffectiveDesktopUpdatesConfig,
): DesktopUpdateSourceSpec | null {
  if (!cfg.sync_active_source) return null
  const needle = cfg.sync_active_source.toLowerCase()
  return cfg.sync_sources.find((s) => s.id.toLowerCase() === needle) ?? null
}

/** Bounds shared with Python `DesktopUpdatesConfig` (`ge=300`, `le=7 days`). */
export const DESKTOP_SYNC_INTERVAL_MIN_SECONDS = 300
export const DESKTOP_SYNC_INTERVAL_MAX_SECONDS = 7 * 24 * 60 * 60
export const DESKTOP_SYNC_BYTES_MIN = 1024
const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/
const SOURCE_NAME_MAX_CHARS = 120

/** One pydantic-style validation problem for the `desktop_updates` section. */
export interface DesktopUpdatesConfigIssue {
  type: string
  loc: Array<string | number>
  msg: string
}

function isInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value)
}

function sourceUrlIssue(
  field: 'api_base_url' | 'base_url',
  raw: unknown,
  loc: Array<string | number>,
): DesktopUpdatesConfigIssue | null {
  const value = typeof raw === 'string' ? raw.trim().replace(/\/+$/, '') : ''
  if (!value) return null
  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    return {
      type: 'value_error',
      loc,
      msg: tr('api.desktop.source_url_invalid', { field }),
    }
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname) {
    return {
      type: 'value_error',
      loc,
      msg: tr('api.desktop.source_url_invalid', { field }),
    }
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    return {
      type: 'value_error',
      loc,
      msg: tr('api.desktop.source_url_unsafe', { field }),
    }
  }
  return null
}

/**
 * Validate an effective `desktop_updates` section the way Python's
 * `DesktopUpdatesConfig` model does. Used before an admin patch is applied or
 * persisted so an invalid upstream or interval never reaches the sync service.
 */
export function validateDesktopUpdatesConfig(section: unknown): DesktopUpdatesConfigIssue[] {
  const issues: DesktopUpdatesConfigIssue[] = []
  if (section === undefined || section === null) return issues
  if (!isRecord(section)) {
    return [
      {
        type: 'model_type',
        loc: ['desktop_updates'],
        msg: tr('api.desktop.section_invalid'),
      },
    ]
  }
  const root: Array<string | number> = ['desktop_updates']
  const integerField = (
    field: 'sync_interval_seconds' | 'sync_max_asset_bytes' | 'sync_max_run_bytes',
    min: number,
    max?: number,
  ): number | null => {
    const value = section[field]
    if (value === undefined) return null
    if (!isInteger(value)) {
      issues.push({
        type: 'int_parsing',
        loc: [...root, field],
        msg: tr('api.desktop.field_integer_required', { field }),
      })
      return null
    }
    if (value < min || (max !== undefined && value > max)) {
      issues.push(
        field === 'sync_interval_seconds'
          ? {
              type: 'greater_than_equal',
              loc: [...root, field],
              msg: tr('api.desktop.interval_out_of_range', {
                min: DESKTOP_SYNC_INTERVAL_MIN_SECONDS,
                max: DESKTOP_SYNC_INTERVAL_MAX_SECONDS,
              }),
            }
          : {
              type: 'greater_than_equal',
              loc: [...root, field],
              msg: tr('api.desktop.byte_limit_invalid', {
                field,
                min: DESKTOP_SYNC_BYTES_MIN,
              }),
            },
      )
      return null
    }
    return value
  }

  integerField(
    'sync_interval_seconds',
    DESKTOP_SYNC_INTERVAL_MIN_SECONDS,
    DESKTOP_SYNC_INTERVAL_MAX_SECONDS,
  )
  const maxAsset = integerField('sync_max_asset_bytes', DESKTOP_SYNC_BYTES_MIN)
  const maxRun = integerField('sync_max_run_bytes', DESKTOP_SYNC_BYTES_MIN)
  if (maxAsset !== null && maxRun !== null && maxRun < maxAsset) {
    issues.push({
      type: 'value_error',
      loc: [...root, 'sync_max_run_bytes'],
      msg: tr('api.desktop.run_limit_too_small'),
    })
  }

  const sources = section['sync_sources'] ?? []
  const sourceIds = new Set<string>()
  const sourceNames = new Set<string>()
  if (!Array.isArray(sources)) {
    issues.push({
      type: 'list_type',
      loc: [...root, 'sync_sources'],
      msg: tr('api.desktop.sources_invalid'),
    })
  } else {
    sources.forEach((raw, index) => {
      const loc = [...root, 'sync_sources', index]
      if (!isRecord(raw)) {
        issues.push({ type: 'model_type', loc, msg: tr('api.desktop.source_invalid') })
        return
      }
      const id = typeof raw['id'] === 'string' ? raw['id'].trim() : ''
      if (!UUID_RE.test(id)) {
        issues.push({
          type: 'uuid_parsing',
          loc: [...loc, 'id'],
          msg: tr('api.desktop.source_id_invalid'),
        })
      } else if (sourceIds.has(id.toLowerCase())) {
        issues.push({
          type: 'value_error',
          loc: [...root, ''],
          msg: tr('api.desktop.source_id_duplicate'),
        })
      } else {
        sourceIds.add(id.toLowerCase())
      }
      const name = typeof raw['name'] === 'string' ? raw['name'].trim() : ''
      if (!name || name.length > SOURCE_NAME_MAX_CHARS) {
        issues.push({
          type: 'value_error',
          loc: [...loc, 'name'],
          msg: tr('api.desktop.source_name_invalid', { max: SOURCE_NAME_MAX_CHARS }),
        })
      } else if (sourceNames.has(name.toLowerCase())) {
        issues.push({
          type: 'value_error',
          loc: [...root, ''],
          msg: tr('api.desktop.source_name_duplicate'),
        })
      } else {
        sourceNames.add(name.toLowerCase())
      }
      const type = typeof raw['type'] === 'string' ? raw['type'].trim().toLowerCase() : ''
      if (type !== 'github' && type !== 'coworker') {
        issues.push({
          type: 'literal_error',
          loc: [...loc, 'type'],
          msg: tr('api.desktop.source_type_invalid'),
        })
      } else if (type === 'github') {
        const repository =
          typeof raw['repository'] === 'string'
            ? raw['repository'].trim().replace(/^\/+|\/+$/g, '')
            : ''
        if (repository && !REPOSITORY_RE.test(repository)) {
          issues.push({
            type: 'value_error',
            loc: [...loc, 'repository'],
            msg: tr('api.desktop.source_repository_invalid'),
          })
        }
        const defaultBase =
          raw['api_base_url'] === undefined ? 'https://api.github.com' : raw['api_base_url']
        const issue = sourceUrlIssue('api_base_url', defaultBase, [...loc, 'api_base_url'])
        if (issue) issues.push(issue)
      } else {
        const issue = sourceUrlIssue('base_url', raw['base_url'], [...loc, 'base_url'])
        if (issue) issues.push(issue)
      }
    })
  }

  const active = section['sync_active_source']
  if (active !== undefined && active !== null) {
    const activeId = typeof active === 'string' ? active.trim() : ''
    if (!activeId || !sourceIds.has(activeId.toLowerCase())) {
      issues.push({
        type: 'value_error',
        loc: [...root, 'sync_active_source'],
        msg: tr('api.desktop.active_source_missing'),
      })
    }
  }
  return issues
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function validateHttpUrl(
  raw: string,
  label: string,
  opts: { allowQueryAndFragment?: boolean } = {},
): string {
  const value = raw.trim().replace(/\/+$/, '')
  if (!value) throw new InvalidReleaseDataError(`${label} must not be empty`)
  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    throw new InvalidReleaseDataError(`${label} is not a valid URL`)
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.host) {
    throw new InvalidReleaseDataError(`${label} must be an absolute HTTP(S) URL`)
  }
  if (parsed.username || parsed.password) {
    throw new InvalidReleaseDataError(`${label} must not contain credentials`)
  }
  if (!opts.allowQueryAndFragment && (parsed.search || parsed.hash)) {
    throw new InvalidReleaseDataError(`${label} must not contain a query or fragment`)
  }
  return value
}

export function buildSourceSummary(source: DesktopUpdateSourceSpec): SyncSourceSummary {
  if (source.type === 'github') {
    return {
      source_id: source.id,
      name: source.name,
      provider: 'github',
      endpoint: source.api_base_url,
      target: source.repository,
      options: {
        include_drafts: source.include_drafts,
        include_prereleases: source.include_prereleases,
        auto_publish: source.auto_publish,
      },
    }
  }
  return {
    source_id: source.id,
    name: source.name,
    provider: 'coworker',
    endpoint: source.base_url,
    target: source.base_url,
    options: {
      include_prereleases: source.include_prereleases,
      auto_publish: source.auto_publish,
    },
  }
}

function isSourceConfigured(source: DesktopUpdateSourceSpec): boolean {
  if (source.type === 'github') {
    return Boolean(source.repository && source.api_base_url)
  }
  return Boolean(source.base_url)
}

function computeRuntimeKey(
  source: DesktopUpdateSourceSpec,
  cfg: EffectiveDesktopUpdatesConfig,
): string {
  const base = [
    source.id,
    source.type,
    source.include_prereleases,
    source.auto_publish,
    cfg.sync_max_asset_bytes,
    cfg.sync_max_run_bytes,
  ]
  if (source.type === 'github') {
    return JSON.stringify([...base, source.api_base_url, source.repository, source.include_drafts])
  }
  return JSON.stringify([...base, source.base_url])
}

export interface SourceAsset {
  asset_id: string
  name: string
  size: number
  digest: string | null
}

export interface SourceRelease {
  release_id: string
  version: ParsedSemVer
  tag_name: string
  name: string
  notes: string
  draft: boolean
  prerelease: boolean
  published_at: string | null
  html_url: string
  assets: Record<string, SourceAsset>
}

export interface ReleasePage {
  releases: SourceRelease[]
  etag: string | null
  not_modified: boolean
  rate_limit: RateLimitInfo
  skipped: string[]
}

export interface DownloadProgressEvent {
  phase: string
  version: string
  asset: string
  bytes_downloaded: number
  bytes_total: number
}

export interface ReleaseSource {
  readonly sourceSummary: SyncSourceSummary
  fetchReleases(etag: string | null, signal?: AbortSignal): Promise<ReleasePage>
  fingerprintRelease(release: SourceRelease): string | null
  downloadRelease(
    release: SourceRelease,
    staging: ReleaseStaging,
    opts: {
      runId: string
      signal?: AbortSignal
      onProgress?: (p: DownloadProgressEvent) => Promise<void>
    },
  ): Promise<Record<string, unknown>>
}

function emptyRateLimit(): RateLimitInfo {
  return { limit: null, remaining: null, reset_at: null, retry_after_seconds: null }
}

function parseRateLimitHeaders(headers: Headers): RateLimitInfo {
  const optInt = (raw: string | null): number | null => {
    if (!raw) return null
    const n = Number(raw)
    return Number.isInteger(n) ? n : null
  }
  const resetTs = optInt(headers.get('x-ratelimit-reset'))
  const retryRaw = headers.get('retry-after')
  let retryAfter: number | null = null
  if (retryRaw) {
    const num = Number(retryRaw)
    if (Number.isFinite(num)) {
      retryAfter = Math.max(0, num)
    } else {
      const parsed = Date.parse(retryRaw)
      if (Number.isFinite(parsed)) {
        retryAfter = Math.max(0, (parsed - Date.now()) / 1000)
      }
    }
  }
  return {
    limit: optInt(headers.get('x-ratelimit-limit')),
    remaining: optInt(headers.get('x-ratelimit-remaining')),
    reset_at: resetTs !== null ? new Date(resetTs * 1000).toISOString() : null,
    retry_after_seconds: retryAfter,
  }
}

async function openUpstreamStream(
  url: string,
  opts: {
    headers?: Record<string, string>
    token?: string
    tokenOrigin: string
    signal?: AbortSignal
    maxRedirects?: number
  },
): Promise<Response> {
  const maxRedirects = opts.maxRedirects ?? 5
  let current = url
  for (let redirects = 0; redirects <= maxRedirects; redirects += 1) {
    const parsed = new URL(validateHttpUrl(current, 'source URL', { allowQueryAndFragment: true }))
    const reqHeaders = new Headers(opts.headers ?? {})
    reqHeaders.set('user-agent', USER_AGENT)
    if (opts.token && parsed.origin === opts.tokenOrigin) {
      reqHeaders.set('authorization', `Bearer ${opts.token}`)
    } else {
      reqHeaders.delete('authorization')
    }
    const res = await fetch(parsed.toString(), {
      method: 'GET',
      headers: reqHeaders,
      redirect: 'manual',
      signal: opts.signal,
    })
    if (!REDIRECT_STATUSES.has(res.status)) {
      return res
    }
    const location = res.headers.get('location')
    await res.body?.cancel().catch(() => {})
    if (!location) throw new Error('redirect response is missing a Location header')
    if (redirects >= maxRedirects) throw new Error('too many redirects from release source')
    const nextUrl = new URL(location, parsed)
    if (parsed.protocol === 'https:' && nextUrl.protocol === 'http:') {
      throw new Error('HTTPS release source redirected to insecure HTTP')
    }
    current = nextUrl.toString()
  }
  throw new Error('too many redirects from release source')
}

async function readLimitedBytes(
  res: Response,
  maxBytes: number,
  truncate: boolean,
): Promise<Uint8Array> {
  if (!res.body) return new Uint8Array(0)
  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      const remaining = maxBytes - total
      if (value.byteLength > remaining) {
        if (truncate) {
          if (remaining > 0) chunks.push(value.subarray(0, remaining))
          await reader.cancel().catch(() => {})
          break
        }
        await reader.cancel().catch(() => {})
        throw new Error(`upstream response exceeds ${maxBytes} bytes`)
      }
      chunks.push(value)
      total += value.byteLength
    }
  } finally {
    reader.releaseLock()
  }
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

async function downloadVerifiedFile(
  url: string,
  destination: string,
  opts: {
    name: string
    expectedSize: number
    expectedSha256: string | null
    token?: string
    tokenOrigin: string
    headers?: Record<string, string>
    maxAssetBytes: number
    maxRunBytes: number
    runBytesBefore: number
    signal?: AbortSignal
    onHttpError: (res: Response, body: Uint8Array) => never
  },
): Promise<{ sha256: string; size: number }> {
  const res = await openUpstreamStream(url, {
    headers: opts.headers,
    token: opts.token,
    tokenOrigin: opts.tokenOrigin,
    signal: opts.signal,
  })
  if (res.status < 200 || res.status >= 300) {
    const errBody = await readLimitedBytes(res, ERROR_RESPONSE_MAX_BYTES, true)
    opts.onHttpError(res, errBody)
  }
  const chunks: Uint8Array[] = []
  const hash = createHash('sha256')
  let size = 0
  const reader = res.body?.getReader()
  if (reader) {
    try {
      while (true) {
        if (opts.signal?.aborted) {
          await reader.cancel().catch(() => {})
          throw new DownloadInterruptedError()
        }
        const { done, value } = await reader.read()
        if (done) break
        if (!value) continue
        size += value.byteLength
        if (size > opts.maxAssetBytes) {
          await reader.cancel().catch(() => {})
          throw new InvalidReleaseDataError(
            `asset exceeds size limit while downloading: ${opts.name}`,
          )
        }
        if (opts.runBytesBefore + size > opts.maxRunBytes) {
          await reader.cancel().catch(() => {})
          throw new InvalidReleaseDataError(
            'release exceeds configured run limit while downloading',
          )
        }
        hash.update(value)
        chunks.push(value)
      }
    } finally {
      reader.releaseLock()
    }
  }
  if (size === 0) {
    throw new InvalidReleaseDataError(`release asset is empty: ${opts.name}`)
  }
  if (size !== opts.expectedSize) {
    throw new InvalidReleaseDataError(
      `release asset size mismatch for ${opts.name}: expected ${opts.expectedSize}, got ${size}`,
    )
  }
  const actualSha = hash.digest('hex')
  if (opts.expectedSha256 && actualSha !== opts.expectedSha256.toLowerCase()) {
    throw new InvalidReleaseDataError(`SHA-256 mismatch for ${opts.name}`)
  }
  const out = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  atomicWriteBytes(destination, out)
  return { sha256: actualSha, size }
}

function errorMessageFromResponse(res: Response, body: Uint8Array): string {
  let detail = ''
  try {
    const parsed = JSON.parse(Buffer.from(body).toString('utf8')) as unknown
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      detail = String((parsed as Record<string, unknown>)['message'] ?? '')
    }
  } catch {
    // ignore parse failure
  }
  return `release source returned HTTP ${res.status}${detail ? `: ${detail}` : ''}`
}

function githubReleaseFingerprint(
  repository: string,
  release: SourceRelease,
  checksums: Record<string, string>,
): string {
  const assets = Object.values(release.assets)
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((asset) => ({
      asset_id: /^\d+$/.test(asset.asset_id) ? Number(asset.asset_id) : asset.asset_id,
      name: asset.name,
      size: asset.size,
      sha256: checksums[asset.name],
    }))
  const payload = {
    assets,
    release_id: /^\d+$/.test(release.release_id) ? Number(release.release_id) : release.release_id,
    repository,
    tag: release.tag_name,
  }
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex')
}

export class GitHubReleaseSource implements ReleaseSource {
  readonly sourceSummary: SyncSourceSummary
  private readonly apiBaseUrl: string
  private readonly repository: string
  private readonly tokenOrigin: string

  constructor(
    private readonly spec: GitHubSourceSpec,
    private readonly maxAssetBytes: number,
    private readonly maxRunBytes: number,
  ) {
    const repo = spec.repository.trim()
    if (!REPOSITORY_RE.test(repo)) {
      throw new InvalidReleaseDataError('repository must be a safe owner/name pair')
    }
    const [owner, name] = repo.split('/', 2)
    if (owner === '.' || owner === '..' || name === '.' || name === '..') {
      throw new InvalidReleaseDataError('repository contains an unsafe path segment')
    }
    this.repository = repo
    this.apiBaseUrl = validateHttpUrl(spec.api_base_url, 'api_base_url')
    this.tokenOrigin = new URL(this.apiBaseUrl).origin
    this.sourceSummary = buildSourceSummary({
      ...spec,
      api_base_url: this.apiBaseUrl,
      repository: this.repository,
    })
  }

  private repositoryApiUrl(): string {
    const [owner, repo] = this.repository.split('/', 2)
    return `${this.apiBaseUrl}/repos/${encodeURIComponent(owner!)}/${encodeURIComponent(repo!)}`
  }

  async fetchReleases(etag: string | null, signal?: AbortSignal): Promise<ReleasePage> {
    const headers: Record<string, string> = {
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
    }
    if (etag) headers['If-None-Match'] = etag
    const res = await openUpstreamStream(`${this.repositoryApiUrl()}/releases?per_page=20`, {
      headers,
      token: this.spec.token,
      tokenOrigin: this.tokenOrigin,
      signal,
    })
    const rateLimit = parseRateLimitHeaders(res.headers)
    const responseEtag = res.headers.get('etag') || etag
    if (res.status === 304) {
      await res.body?.cancel().catch(() => {})
      return {
        releases: [],
        etag: responseEtag,
        not_modified: true,
        rate_limit: rateLimit,
        skipped: [],
      }
    }
    const ok = res.status >= 200 && res.status < 300
    const body = await readLimitedBytes(
      res,
      ok ? RELEASE_LIST_MAX_BYTES : ERROR_RESPONSE_MAX_BYTES,
      !ok,
    )
    if (!ok) {
      this.throwHttpError(res, body, rateLimit)
    }
    let list: unknown
    try {
      list = JSON.parse(Buffer.from(body).toString('utf8'))
    } catch {
      throw new Error('GitHub release list response is invalid')
    }
    if (!Array.isArray(list)) throw new Error('GitHub release list response is invalid')

    const releases: SourceRelease[] = []
    const skipped: string[] = []
    for (const rawItem of list.slice(0, 20)) {
      const [candidate, reason] = this.filterRelease(rawItem)
      if (candidate) releases.push(candidate)
      else {
        log.debug(`Skipped GitHub desktop release: ${reason}`)
        skipped.push(reason)
      }
    }
    return {
      releases,
      etag: responseEtag,
      not_modified: false,
      rate_limit: rateLimit,
      skipped,
    }
  }

  fingerprintRelease(release: SourceRelease): string | null {
    const checksums: Record<string, string> = {}
    for (const [name, asset] of Object.entries(release.assets)) {
      if (!asset.digest) return null
      checksums[name] = asset.digest
    }
    return githubReleaseFingerprint(this.repository, release, checksums)
  }

  private filterRelease(raw: unknown): [SourceRelease | null, string] {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return [null, '<invalid>: malformed release payload']
    }
    const p = raw as Record<string, unknown>
    const tag = String(p['tag_name'] ?? '')
    const label = tag || '<missing tag>'
    const draft = Boolean(p['draft'])
    const prerelease = Boolean(p['prerelease'])
    if (draft && !this.spec.include_drafts) return [null, `${label}: draft releases are disabled`]
    if (prerelease && !this.spec.include_prereleases) {
      return [null, `${label}: prereleases are disabled`]
    }
    let version: ParsedSemVer
    try {
      version = parseSemVer(tag)
    } catch (err) {
      return [null, `${label}: ${err instanceof Error ? err.message : String(err)}`]
    }
    if (version.build.length > 0) {
      return [null, `${label}: canonical desktop assets do not support build metadata`]
    }
    if (prerelease !== version.prerelease.length > 0) {
      return [null, `${label}: prerelease flag does not match the semantic version`]
    }
    const allowed = canonicalAssetNames(version.rawNormalized)
    const assets: Record<string, SourceAsset> = {}
    const rawAssets = Array.isArray(p['assets']) ? p['assets'] : []
    for (const rawAsset of rawAssets) {
      if (!rawAsset || typeof rawAsset !== 'object' || Array.isArray(rawAsset)) continue
      const a = rawAsset as Record<string, unknown>
      const name = String(a['name'] ?? '')
      if (!allowed.has(name)) continue
      if (name in assets) return [null, `${label}: duplicate asset name ${JSON.stringify(name)}`]
      const size = Number(a['size'] ?? 0)
      if (!Number.isFinite(size) || size <= 0) {
        return [null, `${label}: asset ${JSON.stringify(name)} is empty`]
      }
      const rawDigest = typeof a['digest'] === 'string' ? a['digest'].trim() : ''
      let digest: string | null = null
      if (rawDigest) {
        const m = /^sha256:([0-9a-fA-F]{64})$/.exec(rawDigest)
        if (!m) return [null, `${label}: invalid SHA-256 digest for ${JSON.stringify(name)}`]
        digest = m[1]!.toLowerCase()
      }
      assets[name] = {
        asset_id: String(a['id'] ?? ''),
        name,
        size,
        digest,
      }
    }
    const assetKeys = Object.keys(assets)
    if (assetKeys.length === 0 || (assetKeys.length === 1 && assetKeys[0] === CHECKSUM_FILENAME)) {
      return [null, `${label}: no recognized desktop assets`]
    }
    return [
      {
        release_id: String(p['id'] ?? ''),
        version,
        tag_name: tag,
        name: String(p['name'] ?? ''),
        notes: String(p['body'] ?? ''),
        draft,
        prerelease,
        published_at:
          typeof p['published_at'] === 'string'
            ? p['published_at']
            : typeof p['created_at'] === 'string'
              ? p['created_at']
              : null,
        html_url: String(p['html_url'] ?? ''),
        assets,
      },
      '',
    ]
  }

  async downloadRelease(
    release: SourceRelease,
    staging: ReleaseStaging,
    opts: {
      runId: string
      signal?: AbortSignal
      onProgress?: (p: DownloadProgressEvent) => Promise<void>
    },
  ): Promise<Record<string, unknown>> {
    const assetList = Object.values(release.assets)
    if (assetList.length === 0) {
      throw new InvalidReleaseDataError('release does not contain recognized desktop assets')
    }
    const totalDeclared = assetList.reduce((acc, a) => acc + a.size, 0)
    if (totalDeclared > this.maxRunBytes) {
      throw new InvalidReleaseDataError(
        `release exceeds configured run limit: ${totalDeclared} bytes`,
      )
    }
    const oversized = assetList.find((a) => a.size > this.maxAssetBytes)
    if (oversized) {
      throw new InvalidReleaseDataError(`asset exceeds configured size limit: ${oversized.name}`)
    }
    const checksumAsset = release.assets[CHECKSUM_FILENAME]
    if (checksumAsset && checksumAsset.size > CHECKSUM_MAX_BYTES) {
      throw new InvalidReleaseDataError('SHA256SUMS.txt exceeds the checksum size limit')
    }
    const oversizedSig = assetList.find(
      (a) => a.name.endsWith('.sig') && a.size > SIGNATURE_MAX_BYTES,
    )
    if (oversizedSig) {
      throw new InvalidReleaseDataError(
        `signature exceeds the signature size limit: ${oversizedSig.name}`,
      )
    }

    let downloaded = 0
    const checksums: Record<string, string> = {}
    const sizes: Record<string, number> = {}
    let manifestChecksums: Record<string, string> = {}

    const report = async (assetName: string) => {
      await opts.onProgress?.({
        phase: 'downloading',
        version: release.version.rawNormalized,
        asset: assetName,
        bytes_downloaded: downloaded,
        bytes_total: totalDeclared,
      })
    }

    if (checksumAsset) {
      await report(CHECKSUM_FILENAME)
      const res = await downloadVerifiedFile(
        `${this.repositoryApiUrl()}/releases/assets/${encodeURIComponent(checksumAsset.asset_id)}`,
        staging.assetPath(CHECKSUM_FILENAME),
        {
          name: CHECKSUM_FILENAME,
          expectedSize: checksumAsset.size,
          expectedSha256: checksumAsset.digest,
          token: this.spec.token,
          tokenOrigin: this.tokenOrigin,
          headers: { Accept: 'application/octet-stream' },
          maxAssetBytes: CHECKSUM_MAX_BYTES,
          maxRunBytes: this.maxRunBytes,
          runBytesBefore: downloaded,
          signal: opts.signal,
          onHttpError: (r, b) => this.throwHttpError(r, b, parseRateLimitHeaders(r.headers)),
        },
      )
      downloaded += res.size
      sizes[CHECKSUM_FILENAME] = res.size
      checksums[CHECKSUM_FILENAME] = res.sha256
      await report(CHECKSUM_FILENAME)
      const checksumContent = readFileSync(staging.assetPath(CHECKSUM_FILENAME), 'utf8')
      const expectedSet = new Set(Object.keys(release.assets))
      expectedSet.delete(CHECKSUM_FILENAME)
      manifestChecksums = parseSha256Sums(
        checksumContent,
        release.version.rawNormalized,
        expectedSet,
      )
    }

    const restNames = Object.keys(release.assets)
      .filter((n) => n !== CHECKSUM_FILENAME)
      .sort()
    for (const filename of restNames) {
      if (opts.signal?.aborted) throw new DownloadInterruptedError()
      const asset = release.assets[filename]!
      await report(filename)
      const res = await downloadVerifiedFile(
        `${this.repositoryApiUrl()}/releases/assets/${encodeURIComponent(asset.asset_id)}`,
        staging.assetPath(filename),
        {
          name: filename,
          expectedSize: asset.size,
          expectedSha256: manifestChecksums[filename] ?? asset.digest,
          token: this.spec.token,
          tokenOrigin: this.tokenOrigin,
          headers: { Accept: 'application/octet-stream' },
          maxAssetBytes: filename.endsWith('.sig')
            ? Math.min(this.maxAssetBytes, SIGNATURE_MAX_BYTES)
            : this.maxAssetBytes,
          maxRunBytes: this.maxRunBytes,
          runBytesBefore: downloaded,
          signal: opts.signal,
          onHttpError: (r, b) => this.throwHttpError(r, b, parseRateLimitHeaders(r.headers)),
        },
      )
      downloaded += res.size
      sizes[filename] = res.size
      checksums[filename] = res.sha256
      await report(filename)
    }

    const syncedAt = new Date().toISOString()
    const platforms: Record<string, DesktopAssetRecord> = {}
    const installers: Record<string, DesktopAssetRecord> = {}
    for (const spec of CANONICAL_ASSET_SPECS) {
      const filename = canonicalAssetFilename(spec, release.version.rawNormalized)
      const fileSize = sizes[filename]
      if (fileSize === undefined) continue
      const assetRec: DesktopAssetRecord = {
        file: filename,
        kind: spec.kind,
        size: fileSize,
        sha256: checksums[filename]!,
        uploaded_at: syncedAt,
      }
      const sigName = canonicalSignatureFilename(spec, release.version.rawNormalized)
      if (sigName && sizes[sigName] !== undefined) {
        const sigText = readFileSync(staging.assetPath(sigName), 'utf8').trim()
        if (!sigText) {
          throw new InvalidReleaseDataError(`signature file is empty: ${sigName}`)
        }
        assetRec.signature = sigText
        assetRec.signature_file = sigName
      }
      if (spec.kind === 'updater') platforms[spec.platform] = assetRec
      else installers[spec.platform] = assetRec
    }
    const fingerprint = githubReleaseFingerprint(this.repository, release, checksums)
    return {
      version: release.version.rawNormalized,
      notes: release.notes,
      pub_date: release.published_at ?? syncedAt,
      published: false,
      platforms,
      installers,
      source: {
        type: 'github_release',
        api_base_url: this.apiBaseUrl,
        repository: this.repository,
        release_id: release.release_id,
        tag: release.tag_name,
        html_url: release.html_url,
        draft: release.draft,
        prerelease: release.prerelease,
        fingerprint,
        run_id: opts.runId,
        synced_at: syncedAt,
      },
    }
  }

  private throwHttpError(res: Response, body: Uint8Array, rateLimit: RateLimitInfo): never {
    const msg = errorMessageFromResponse(res, body)
    if (
      res.status === 429 ||
      (res.status === 403 && (rateLimit.remaining === 0 || rateLimit.retry_after_seconds !== null))
    ) {
      throw new RateLimitError(msg, rateLimit, res.status)
    }
    throw new Error(msg)
  }
}

export class CoworkerReleaseSource implements ReleaseSource {
  readonly sourceSummary: SyncSourceSummary
  private readonly baseUrl: string
  private readonly tokenOrigin: string

  constructor(
    private readonly spec: CoworkerSourceSpec,
    private readonly maxAssetBytes: number,
    private readonly maxRunBytes: number,
  ) {
    this.baseUrl = validateHttpUrl(spec.base_url, 'base_url')
    this.tokenOrigin = new URL(this.baseUrl).origin
    this.sourceSummary = buildSourceSummary({ ...spec, base_url: this.baseUrl })
  }

  async fetchReleases(etag: string | null, signal?: AbortSignal): Promise<ReleasePage> {
    const headers: Record<string, string> = { Accept: 'application/json' }
    if (etag) headers['If-None-Match'] = etag
    const url = new URL(
      'api/desktop-updates/feed/v1/releases?limit=20',
      `${this.baseUrl}/`,
    ).toString()
    const res = await openUpstreamStream(url, {
      headers,
      token: this.spec.token,
      tokenOrigin: this.tokenOrigin,
      signal,
    })
    const responseEtag = res.headers.get('etag') || etag
    if (res.status === 304) {
      await res.body?.cancel().catch(() => {})
      return {
        releases: [],
        etag: responseEtag,
        not_modified: true,
        rate_limit: emptyRateLimit(),
        skipped: [],
      }
    }
    const ok = res.status >= 200 && res.status < 300
    const body = await readLimitedBytes(
      res,
      ok ? RELEASE_LIST_MAX_BYTES : ERROR_RESPONSE_MAX_BYTES,
      !ok,
    )
    if (!ok) throw new Error(errorMessageFromResponse(res, body))
    let payload: unknown
    try {
      payload = JSON.parse(Buffer.from(body).toString('utf8'))
    } catch {
      throw new Error('Coworker release feed response is invalid')
    }
    const obj = asRec(payload)
    if (obj['schema_version'] !== 1 || !Array.isArray(obj['releases'])) {
      throw new Error('unsupported Coworker feed schema version')
    }
    const releases: SourceRelease[] = []
    const skipped: string[] = []
    for (const rawItem of obj['releases'].slice(0, 20)) {
      const item = asRec(rawItem)
      const versionStr = String(item['version'] ?? '')
      const label = versionStr || String(item['id'] ?? '') || '<missing version>'
      let version: ParsedSemVer
      try {
        version = parseSemVer(versionStr)
      } catch (err) {
        skipped.push(`${label}: ${err instanceof Error ? err.message : String(err)}`)
        continue
      }
      const prerelease = Boolean(item['prerelease'])
      if (prerelease && !this.spec.include_prereleases) {
        skipped.push(`${label}: prereleases are disabled`)
        continue
      }
      if (prerelease !== version.prerelease.length > 0) {
        skipped.push(`${label}: prerelease flag does not match the semantic version`)
        continue
      }
      const manifestUrl = new URL(String(item['manifest_url'] ?? ''), `${this.baseUrl}/`).toString()
      releases.push({
        release_id: String(item['id'] ?? version.rawNormalized),
        version,
        tag_name: versionStr,
        name: versionStr,
        notes: String(item['notes'] ?? ''),
        draft: false,
        prerelease,
        published_at: typeof item['pub_date'] === 'string' ? item['pub_date'] : null,
        html_url: manifestUrl,
        assets: {},
      })
    }
    return {
      releases,
      etag: responseEtag,
      not_modified: false,
      rate_limit: emptyRateLimit(),
      skipped,
    }
  }

  fingerprintRelease(): string | null {
    return null
  }

  async downloadRelease(
    release: SourceRelease,
    staging: ReleaseStaging,
    opts: {
      runId: string
      signal?: AbortSignal
      onProgress?: (p: DownloadProgressEvent) => Promise<void>
    },
  ): Promise<Record<string, unknown>> {
    const manifestRes = await openUpstreamStream(release.html_url, {
      headers: { Accept: 'application/json' },
      token: this.spec.token,
      tokenOrigin: this.tokenOrigin,
      signal: opts.signal,
    })
    const mOk = manifestRes.status >= 200 && manifestRes.status < 300
    const mBody = await readLimitedBytes(
      manifestRes,
      mOk ? MANIFEST_MAX_BYTES : ERROR_RESPONSE_MAX_BYTES,
      !mOk,
    )
    if (!mOk) throw new Error(errorMessageFromResponse(manifestRes, mBody))
    const manifest = asRec(JSON.parse(Buffer.from(mBody).toString('utf8')))
    if (manifest['schema_version'] !== 1)
      throw new Error('unsupported Coworker manifest schema version')
    const item = asRec(manifest['release'])
    if (String(item['version'] ?? '') !== release.version.rawNormalized) {
      throw new InvalidReleaseDataError('Coworker manifest version does not match feed list')
    }
    const rawAssets = Array.isArray(item['assets']) ? item['assets'].map(asRec) : []
    const totalDeclared = rawAssets.reduce((acc, a) => acc + Number(a['size'] ?? 0), 0)
    if (totalDeclared > this.maxRunBytes) {
      throw new InvalidReleaseDataError(
        `release exceeds configured run limit: ${totalDeclared} bytes`,
      )
    }

    const seen = new Set<string>()
    let downloaded = 0
    const platforms: Record<string, DesktopAssetRecord> = {}
    const installers: Record<string, DesktopAssetRecord> = {}
    const fingerprintAssets: Array<Record<string, unknown>> = []

    for (const a of rawAssets) {
      if (opts.signal?.aborted) throw new DownloadInterruptedError()
      const kind = String(a['kind'] ?? '')
      const platform = String(a['platform'] ?? '')
      const file = validateFilename(String(a['file'] ?? ''))
      const size = Number(a['size'] ?? 0)
      const sha256 = String(a['sha256'] ?? '').toLowerCase()
      const sig = String(a['signature'] ?? '').trim()
      const downloadUrl = new URL(String(a['download_url'] ?? ''), `${this.baseUrl}/`).toString()
      const key = `${kind}:${platform}`
      if (seen.has(key))
        throw new InvalidReleaseDataError(`duplicate Coworker feed asset for ${platform}/${kind}`)
      seen.add(key)
      if (kind !== 'updater' && kind !== 'installer')
        throw new InvalidReleaseDataError('asset kind must be updater or installer')
      if (!SHA256_RE.test(sha256))
        throw new InvalidReleaseDataError('sha256 must be a hex SHA-256 digest')
      if (kind === 'updater' && !sig)
        throw new InvalidReleaseDataError(`updater signature is missing for ${platform}`)
      if (size > this.maxAssetBytes)
        throw new InvalidReleaseDataError(`asset exceeds configured size limit: ${file}`)

      await opts.onProgress?.({
        phase: 'downloading',
        version: release.version.rawNormalized,
        asset: file,
        bytes_downloaded: downloaded,
        bytes_total: totalDeclared,
      })
      const res = await downloadVerifiedFile(downloadUrl, staging.assetPath(file), {
        name: file,
        expectedSize: size,
        expectedSha256: sha256,
        token: this.spec.token,
        tokenOrigin: this.tokenOrigin,
        headers: { Accept: 'application/octet-stream' },
        maxAssetBytes: this.maxAssetBytes,
        maxRunBytes: this.maxRunBytes,
        runBytesBefore: downloaded,
        signal: opts.signal,
        onHttpError: (r, b) => {
          throw new Error(errorMessageFromResponse(r, b))
        },
      })
      downloaded += res.size
      const stored: DesktopAssetRecord = {
        file,
        kind,
        size: res.size,
        sha256: res.sha256,
        uploaded_at: new Date().toISOString(),
        ...(sig ? { signature: sig } : {}),
      }
      if (kind === 'updater') platforms[platform] = stored
      else installers[platform] = stored
      fingerprintAssets.push({ platform, kind, file, size: res.size, sha256: res.sha256 })
      await opts.onProgress?.({
        phase: 'downloading',
        version: release.version.rawNormalized,
        asset: file,
        bytes_downloaded: downloaded,
        bytes_total: totalDeclared,
      })
    }
    if (Object.keys(platforms).length === 0) {
      throw new InvalidReleaseDataError('Coworker manifest does not contain updater assets')
    }
    const syncedAt = new Date().toISOString()
    const pubDate = typeof item['pub_date'] === 'string' ? item['pub_date'] : syncedAt
    const revision = String(item['revision'] ?? '')
    fingerprintAssets.sort((a, b) =>
      `${a['platform']}:${a['kind']}`.localeCompare(`${b['platform']}:${b['kind']}`),
    )
    const fpPayload = {
      assets: fingerprintAssets.map((a) => ({
        file: a['file'],
        kind: a['kind'],
        platform: a['platform'],
        sha256: a['sha256'],
        size: a['size'],
      })),
      base_url: this.baseUrl,
      revision,
    }
    const fingerprint = createHash('sha256').update(JSON.stringify(fpPayload)).digest('hex')
    return {
      version: release.version.rawNormalized,
      notes: String(item['notes'] ?? ''),
      pub_date: pubDate,
      published: false,
      platforms,
      installers,
      source: {
        type: 'coworker_release',
        source_id: this.spec.id,
        base_url: this.baseUrl,
        release_id: String(item['id'] ?? ''),
        revision,
        prerelease: Boolean(item['prerelease']),
        fingerprint,
        run_id: opts.runId,
        synced_at: syncedAt,
      },
    }
  }
}

export interface SyncRuntimeSpec {
  source: ReleaseSource | null
  sourceSummary: SyncSourceSummary | null
  runtimeKey: string | null
  token: string
  intervalSeconds: number
  enabled: boolean
  ready: boolean
  readiness: SyncReadiness
  autoPublish: boolean
  configError?: string
}

export function buildRuntimeSpec(cfg: EffectiveDesktopUpdatesConfig): SyncRuntimeSpec {
  const active = activeSyncSource(cfg)
  if (!active) {
    return {
      source: null,
      sourceSummary: null,
      runtimeKey: null,
      token: '',
      intervalSeconds: cfg.sync_interval_seconds,
      enabled: false,
      ready: false,
      readiness: 'disabled',
      autoPublish: false,
    }
  }
  const summary = buildSourceSummary(active)
  if (!isSourceConfigured(active)) {
    return {
      source: null,
      sourceSummary: summary,
      runtimeKey: computeRuntimeKey(active, cfg),
      token: active.token,
      intervalSeconds: cfg.sync_interval_seconds,
      enabled: false,
      ready: false,
      readiness: 'unconfigured',
      autoPublish: active.auto_publish,
    }
  }
  try {
    const source: ReleaseSource =
      active.type === 'github'
        ? new GitHubReleaseSource(active, cfg.sync_max_asset_bytes, cfg.sync_max_run_bytes)
        : new CoworkerReleaseSource(active, cfg.sync_max_asset_bytes, cfg.sync_max_run_bytes)
    return {
      source,
      sourceSummary: summary,
      runtimeKey: computeRuntimeKey(active, cfg),
      token: active.token,
      intervalSeconds: cfg.sync_interval_seconds,
      enabled: true,
      ready: true,
      readiness: 'ready',
      autoPublish: active.auto_publish,
    }
  } catch (err) {
    return {
      source: null,
      sourceSummary: summary,
      runtimeKey: computeRuntimeKey(active, cfg),
      token: active.token,
      intervalSeconds: cfg.sync_interval_seconds,
      enabled: false,
      ready: false,
      readiness: 'config_error',
      autoPublish: active.auto_publish,
      configError: err instanceof Error ? err.message : String(err),
    }
  }
}

export class DesktopUpdateSyncService {
  private source: ReleaseSource | null
  private sourceSummary: SyncSourceSummary | null
  private runtimeKey: string | null
  private token: string
  private intervalSeconds: number
  private enabled: boolean
  private ready: boolean
  private readiness: SyncReadiness
  private autoPublish: boolean
  private initialized = false
  private closed = false
  private currentTask: Promise<SyncStatus> | null = null
  private currentRunId: string | null = null
  private currentAbort: AbortController | null = null
  private schedulerTimer: NodeJS.Timeout | null = null
  /** Bumped whenever scheduling is (re)armed or stopped, to drop stale async arming. */
  private scheduleGeneration = 0
  private activeStatus: SyncStatus | null = null
  onReleasePublished?: (version: string) => Promise<void> | void

  constructor(
    readonly store: DesktopReleaseStore,
    spec: SyncRuntimeSpec,
    opts: { onReleasePublished?: (version: string) => Promise<void> | void } = {},
  ) {
    this.source = spec.source
    this.sourceSummary = spec.sourceSummary
    this.runtimeKey = spec.runtimeKey
    this.token = spec.token
    this.intervalSeconds = spec.intervalSeconds
    this.enabled = spec.enabled && spec.source !== null
    this.ready = spec.ready
    this.readiness = spec.readiness
    this.autoPublish = spec.autoPublish
    this.onReleasePublished = opts.onReleasePublished
  }

  get running(): boolean {
    return this.currentTask !== null
  }

  private async ensureInitialized(): Promise<void> {
    if (this.initialized) return
    await this.store.cleanupStaging()
    const status = await this.store.readSyncState()
    const next: SyncStatus = {
      ...status,
      enabled: this.enabled,
      ready: this.ready,
      readiness: this.readiness,
      source: this.sourceSummary,
      ...(syncSourceSummaryEqual(status.source, this.sourceSummary) ? {} : { etag: null }),
      ...(status.outcome === 'running'
        ? {
            outcome: 'interrupted',
            phase: 'interrupted',
            finished_at: new Date().toISOString(),
            last_error: 'previous synchronization was interrupted',
            next_run_at: null,
          }
        : {}),
    }
    await this.store.writeSyncState(next)
    this.initialized = true
  }

  /**
   * Python `_scheduler`: a scheduler iteration that raised (planning the next
   * run or queueing the scheduled one) is reported at error, and scheduling
   * goes on.
   */
  private schedulerIterationFailed(err: unknown): void {
    log.error('Desktop release sync scheduler iteration failed', err)
  }

  /**
   * Arm the next scheduled run the way Python's `_scheduler` loop does: honour the
   * `next_run_at` a previous run (or a previous process) left behind — a rate-limit
   * back-off survives restarts this way — and otherwise record `now + interval`.
   */
  private scheduleNextTimer(): void {
    const generation = ++this.scheduleGeneration
    if (this.schedulerTimer) {
      clearTimeout(this.schedulerTimer)
      this.schedulerTimer = null
    }
    if (this.closed || !this.enabled || !this.ready || !this.source) return
    const stillCurrent = (): boolean =>
      generation === this.scheduleGeneration &&
      !this.closed &&
      this.enabled &&
      this.ready &&
      this.source !== null
    void (async () => {
      const status = await this.store.readSyncState()
      if (!stillCurrent()) return
      const now = Date.now()
      const stored = status.next_run_at ? Date.parse(status.next_run_at) : Number.NaN
      let nextRunAt = Number.isFinite(stored) ? stored : Number.NaN
      if (!Number.isFinite(nextRunAt) || nextRunAt <= now) {
        nextRunAt = now + this.intervalSeconds * 1000
        await this.store.writeSyncState({
          ...status,
          next_run_at: new Date(nextRunAt).toISOString(),
        })
        if (!stillCurrent()) return
      }
      this.schedulerTimer = setTimeout(
        () => {
          this.schedulerTimer = null
          if (!stillCurrent()) return
          void this.requestSync('scheduled').catch((err: unknown) => {
            this.schedulerIterationFailed(err)
          })
        },
        Math.max(0, nextRunAt - Date.now()),
      )
      this.schedulerTimer.unref?.()
    })().catch((err: unknown) => {
      // A failed state read leaves nothing armed; the next trigger re-arms the timer.
      this.schedulerIterationFailed(err)
    })
  }

  async start(opts: { runImmediately?: boolean } = {}): Promise<void> {
    await this.ensureInitialized()
    if (this.closed || !this.enabled || !this.ready || !this.source) return
    if (opts.runImmediately) {
      await this.requestSync('scheduled').catch((err: unknown) => {
        this.schedulerIterationFailed(err)
      })
    }
    this.scheduleNextTimer()
  }

  async status(): Promise<SyncStatus> {
    await this.ensureInitialized()
    if (this.activeStatus) return this.activeStatus
    return await this.store.readSyncState()
  }

  async requestSync(
    trigger: 'manual' | 'scheduled' = 'manual',
  ): Promise<{ run_id: string; coalesced: boolean }> {
    await this.ensureInitialized()
    if (this.closed) throw new Error('sync service has been stopped')
    if (!this.enabled) throw new Error('sync service is disabled')
    if (!this.ready || !this.source) throw new Error('sync source is not configured')
    if (this.currentTask && this.currentRunId) {
      return { run_id: this.currentRunId, coalesced: true }
    }
    const runId = randomBytes(16).toString('hex')
    const prev = await this.store.readSyncState()
    const queued: SyncStatus = {
      ...prev,
      enabled: this.enabled,
      ready: this.ready,
      readiness: this.readiness,
      source: this.sourceSummary,
      outcome: 'running',
      run_id: runId,
      trigger,
      phase: 'queued',
      version: null,
      asset: null,
      bytes_downloaded: 0,
      bytes_total: 0,
      requested_at: new Date().toISOString(),
      started_at: null,
      finished_at: null,
      next_run_at: null,
      last_error: '',
    }
    this.activeStatus = queued
    await this.store.writeSyncState(queued)
    const ac = new AbortController()
    this.currentAbort = ac
    this.currentRunId = runId
    const task = this.runSync(trigger, runId, ac.signal).finally(() => {
      if (this.currentRunId === runId) {
        this.currentTask = null
        this.currentRunId = null
        this.currentAbort = null
      }
      this.scheduleNextTimer()
    })
    this.currentTask = task
    return { run_id: runId, coalesced: false }
  }

  async syncNow(): Promise<SyncStatus> {
    await this.requestSync('manual')
    if (this.currentTask) {
      return await this.currentTask
    }
    return await this.status()
  }

  async reconfigure(spec: SyncRuntimeSpec): Promise<void> {
    await this.ensureInitialized()
    if (this.closed) return
    const runtimeChanged = this.runtimeKey !== spec.runtimeKey || this.token !== spec.token
    this.intervalSeconds = spec.intervalSeconds
    this.enabled = spec.enabled && spec.source !== null
    this.ready = spec.ready
    this.readiness = spec.readiness
    this.sourceSummary = spec.sourceSummary
    this.autoPublish = spec.autoPublish

    if (runtimeChanged) {
      this.runtimeKey = spec.runtimeKey
      this.token = spec.token
      this.source = spec.source
      if (this.schedulerTimer) {
        clearTimeout(this.schedulerTimer)
        this.schedulerTimer = null
      }
      if (this.currentAbort) {
        this.currentAbort.abort()
      }
      if (this.currentTask) {
        await this.currentTask.catch(() => {})
      }
    }

    const cur = await this.store.readSyncState()
    const next: SyncStatus = {
      ...cur,
      enabled: this.enabled,
      ready: this.ready,
      readiness: this.readiness,
      source: this.sourceSummary,
      next_run_at: null,
      ...(runtimeChanged ? { etag: null } : {}),
      ...(runtimeChanged && cur.outcome === 'running'
        ? {
            outcome: 'interrupted',
            phase: 'interrupted',
            finished_at: new Date().toISOString(),
            last_error: 'synchronization reconfigured',
          }
        : {}),
    }
    await this.store.writeSyncState(next)
    this.scheduleNextTimer()
  }

  async stop(): Promise<void> {
    if (this.closed) return
    this.closed = true
    // Invalidate an arming that is still awaiting its state read.
    this.scheduleGeneration += 1
    if (this.schedulerTimer) {
      clearTimeout(this.schedulerTimer)
      this.schedulerTimer = null
    }
    if (this.currentAbort) {
      this.currentAbort.abort()
    }
    if (this.currentTask) {
      await this.currentTask.catch(() => {})
    }
    if (this.initialized) {
      const cur = await this.store.readSyncState()
      // Python `stop()`: a stopped service holds no planned next run.
      if (cur.outcome === 'running' || cur.next_run_at !== null) {
        await this.store.writeSyncState({
          ...cur,
          ...(cur.outcome === 'running'
            ? {
                outcome: 'interrupted' as const,
                phase: 'interrupted',
                finished_at: new Date().toISOString(),
                last_error: 'synchronization stopped',
              }
            : {}),
          next_run_at: null,
        })
      }
    }
  }

  private async runSync(
    trigger: 'manual' | 'scheduled',
    runId: string,
    signal: AbortSignal,
  ): Promise<SyncStatus> {
    const source = this.source
    if (!source) throw new Error('sync source is not configured')
    const previous = await this.store.readSyncState()
    const sourceSummary = this.sourceSummary ?? source.sourceSummary
    const etag = syncSourceSummaryEqual(previous.source, sourceSummary) ? previous.etag : null
    const startedAt = new Date().toISOString()
    let running: SyncStatus = {
      ...previous,
      enabled: this.enabled,
      ready: this.ready,
      readiness: this.readiness,
      source: sourceSummary,
      outcome: 'running',
      run_id: runId,
      trigger,
      phase: 'checking',
      version: null,
      asset: null,
      bytes_downloaded: 0,
      bytes_total: 0,
      requested_at: startedAt,
      started_at: startedAt,
      finished_at: null,
      next_run_at: null,
      last_error: '',
      checked_releases: 0,
      imported_versions: [],
      skipped_releases: [],
    }
    this.activeStatus = running
    await this.store.writeSyncState(running)

    const skipped: string[] = []
    let checked = 0
    try {
      const page = await source.fetchReleases(etag, signal)
      skipped.push(...page.skipped)
      if (page.not_modified) {
        return await this.finish(running, runId, {
          outcome: 'not_modified',
          etag: page.etag,
          skipped,
          rateLimit: page.rate_limit,
        })
      }
      checked = page.releases.length
      if (page.releases.length === 0) {
        return await this.finish(running, runId, {
          outcome: 'no_updates',
          etag: page.etag,
          checked,
          skipped,
          rateLimit: page.rate_limit,
        })
      }

      let candidate = page.releases[0]!
      for (const rel of page.releases.slice(1)) {
        if (compareSemVer(rel.version, candidate.version) > 0) candidate = rel
      }
      const version = candidate.version.rawNormalized
      for (const rel of page.releases) {
        if (rel !== candidate)
          skipped.push(`${rel.version.rawNormalized}: lower-priority eligible release`)
      }
      running = { ...running, phase: 'selecting', version }
      this.activeStatus = running
      await this.store.writeSyncState(running)

      const [existing, latest] = await this.store.readReleaseAndLatest(version)
      if (existing) {
        const fp = source.fingerprintRelease(candidate)
        if (fp) {
          return await this.finishExisting(
            running,
            runId,
            version,
            existing,
            fp,
            page.etag,
            checked,
            skipped,
            page.rate_limit,
          )
        }
      }
      if (!existing && latest && latest.version) {
        const latestVer = parseSemVer(latest.version)
        if (compareSemVer(candidate.version, latestVer) <= 0) {
          skipped.push(`${version}: candidate is not newer than latest ${latest.version}`)
          return await this.finish(running, runId, {
            outcome: 'no_updates',
            etag: page.etag,
            checked,
            skipped,
            rateLimit: page.rate_limit,
          })
        }
      }

      const staging = this.store.staging(version).enter()
      try {
        const metadata = await source.downloadRelease(candidate, staging, {
          runId,
          signal,
          onProgress: async (p) => {
            if (this.currentRunId !== runId) return
            running = {
              ...running,
              phase: p.phase,
              version: p.version,
              asset: p.asset,
              bytes_downloaded: p.bytes_downloaded,
              bytes_total: p.bytes_total,
            }
            this.activeStatus = running
            await this.store.writeSyncState(running)
          },
        })
        const metaSrc = asRec(metadata['source'])
        const fp = typeof metaSrc['fingerprint'] === 'string' ? metaSrc['fingerprint'] : ''
        if (existing) {
          return await this.finishExisting(
            running,
            runId,
            version,
            existing,
            fp,
            page.etag,
            checked,
            skipped,
            page.rate_limit,
          )
        }
        running = { ...running, phase: 'committing', asset: null }
        this.activeStatus = running
        await this.store.writeSyncState(running)
        try {
          await staging.commit(metadata)
        } catch (err) {
          if (err instanceof ReleaseExistsError) {
            const raced = await this.store.readRelease(version)
            return await this.finishExisting(
              running,
              runId,
              version,
              raced,
              fp,
              page.etag,
              checked,
              skipped,
              page.rate_limit,
            )
          }
          throw err
        }
      } finally {
        staging.cleanup()
      }

      if (this.autoPublish) {
        running = { ...running, phase: 'publishing', asset: null }
        this.activeStatus = running
        await this.store.writeSyncState(running)
        await this.store.publishRelease(version)
        try {
          await this.onReleasePublished?.(version)
        } catch (err) {
          // Notification failure never turns a published release into sync failure
          log.warn(`Desktop release publish notification failed for ${version}`, err)
        }
      }

      return await this.finish(running, runId, {
        outcome: 'succeeded',
        etag: page.etag,
        checked,
        imported: [version],
        skipped,
        rateLimit: page.rate_limit,
      })
    } catch (err) {
      if (err instanceof DownloadInterruptedError || signal.aborted) {
        return await this.finish(running, runId, {
          outcome: 'interrupted',
          checked,
          skipped,
          error: 'synchronization interrupted',
        })
      }
      if (err instanceof RateLimitError) {
        const retryMs = (err.rateLimit.retry_after_seconds ?? 0) * 1000
        const resetMs = err.rateLimit.reset_at ? Date.parse(err.rateLimit.reset_at) : 0
        const nextRunAt = new Date(Math.max(Date.now() + retryMs, resetMs)).toISOString()
        return await this.finish(running, runId, {
          outcome: 'rate_limited',
          checked,
          skipped,
          error: err.message,
          rateLimit: err.rateLimit,
          nextRunAt,
        })
      }
      log.error('Desktop release synchronization failed', err)
      return await this.finish(running, runId, {
        outcome: 'failed',
        checked,
        skipped,
        error: err instanceof Error ? err.message : String(err),
      })
    } finally {
      this.activeStatus = null
    }
  }

  private async finishExisting(
    running: SyncStatus,
    runId: string,
    version: string,
    existing: Record<string, unknown>,
    fingerprint: string,
    etag: string | null,
    checked: number,
    skipped: string[],
    rateLimit: RateLimitInfo,
  ): Promise<SyncStatus> {
    const existingSrc = asRec(existing['source'])
    const existingFp =
      typeof existingSrc['fingerprint'] === 'string' ? existingSrc['fingerprint'] : ''
    let outcome: SyncOutcome
    let error = ''
    if (existingFp && existingFp === fingerprint) {
      skipped.push(`${version}: identical source release already exists`)
      outcome = 'no_updates'
    } else {
      skipped.push(`${version}: local release conflicts with source fingerprint`)
      outcome = 'conflict'
      error = 'local release conflicts with source fingerprint'
    }
    return await this.finish(running, runId, {
      outcome,
      etag,
      checked,
      skipped,
      error,
      rateLimit,
    })
  }

  private async finish(
    running: SyncStatus,
    runId: string,
    opts: {
      outcome: SyncOutcome
      etag?: string | null
      checked?: number
      imported?: string[]
      skipped?: string[]
      error?: string
      rateLimit?: RateLimitInfo
      nextRunAt?: string | null
    },
  ): Promise<SyncStatus> {
    const finishedAt = new Date().toISOString()
    const base = this.activeStatus ?? running
    const status: SyncStatus = {
      ...base,
      outcome: opts.outcome,
      run_id: runId,
      phase: opts.outcome,
      asset: null,
      finished_at: finishedAt,
      next_run_at: opts.nextRunAt ?? null,
      last_error: opts.error ?? '',
      checked_releases: opts.checked ?? 0,
      imported_versions: opts.imported ?? [],
      skipped_releases: opts.skipped ?? [],
      ...(opts.etag !== undefined ? { etag: opts.etag } : {}),
      ...(opts.rateLimit !== undefined ? { rate_limit: opts.rateLimit } : {}),
      ...(opts.outcome === 'succeeded' ||
      opts.outcome === 'not_modified' ||
      opts.outcome === 'no_updates'
        ? { last_success_at: finishedAt }
        : {}),
    }
    if (this.currentRunId === runId) {
      await this.store.writeSyncState(status)
    }
    return status
  }
}

export function summarizeDesktopRelease(release: DesktopReleaseRecord): Record<string, unknown> {
  return {
    version: release.version,
    notes: release.notes ?? '',
    pub_date: release.pub_date ?? '',
    published: Boolean(release.published),
    platforms: Object.keys(release.platforms ?? {}).sort(),
    installers: Object.keys(release.installers ?? {}).sort(),
    created_at: release.created_at ?? null,
    updated_at: release.updated_at ?? null,
    source: release.source ?? null,
  }
}

export async function buildPublishedReleaseManifest(
  store: DesktopReleaseStore,
  release: DesktopReleaseRecord,
): Promise<{
  schema_version: 1
  release: {
    id: string
    version: string
    notes: string
    pub_date: string
    prerelease: boolean
    revision: string
    assets: Array<{
      platform: string
      kind: 'updater' | 'installer'
      file: string
      size: number
      sha256: string
      signature: string
      download_url: string
    }>
  }
}> {
  const version = String(release.version || '')
  const source = asRec(release.source)
  const prerelease = Boolean(source['prerelease'])
  const assets: Array<{
    platform: string
    kind: 'updater' | 'installer'
    file: string
    size: number
    sha256: string
    signature: string
    download_url: string
  }> = []
  for (const colName of ['platforms', 'installers'] as const) {
    const col = release[colName] ?? {}
    for (const platform of Object.keys(col).sort()) {
      const asset = col[platform]
      if (!asset || !asset.file) continue
      const sha256 = asset.sha256?.toLowerCase() || (await store.assetSha256(version, asset.file))
      const size = asset.size || statSync(store.assetPath(version, asset.file)).size
      assets.push({
        platform,
        kind: asset.kind ?? (colName === 'platforms' ? 'updater' : 'installer'),
        file: asset.file,
        size,
        sha256,
        signature: String(asset.signature ?? ''),
        download_url: `/api/desktop-updates/assets/${encodeURIComponent(version)}/${encodeURIComponent(asset.file)}`,
      })
    }
  }
  const canonicalAssets = assets.map((a) => ({
    download_url: a.download_url,
    file: a.file,
    kind: a.kind,
    platform: a.platform,
    sha256: a.sha256,
    signature: a.signature,
    size: a.size,
  }))
  const revDigest = createHash('sha256').update(JSON.stringify(canonicalAssets)).digest('hex')
  return {
    schema_version: 1,
    release: {
      id: version,
      version,
      notes: String(release.notes ?? ''),
      pub_date: String(release.pub_date || release.updated_at || ''),
      prerelease,
      revision: `sha256:${revDigest}`,
      assets,
    },
  }
}

export interface DesktopVersionCount {
  version: string | null
  desktops: number
  active_desktops: number
  outdated: boolean | null
}

export interface DesktopVersionStatistics {
  latest_version: string | null
  total_desktops: number
  active_desktops: number
  outdated_desktops: number
  unknown_version_desktops: number
  versions: DesktopVersionCount[]
}

function desktopIdFromRegistration(reg: CommunicateRegistration): string {
  const metaId = String(reg.metadata['desktop_id'] ?? '').trim()
  if (metaId) return metaId
  return reg.client_id.split(':')[0]?.trim() ?? ''
}

function compareVersionsDesc(left: string | null, right: string | null): number {
  if (left === null) return right === null ? 0 : 1
  if (right === null) return -1
  let leftSv: ParsedSemVer | null
  let rightSv: ParsedSemVer | null
  try {
    leftSv = parseSemVer(left)
  } catch {
    leftSv = null
  }
  try {
    rightSv = parseSemVer(right)
  } catch {
    rightSv = null
  }
  if (leftSv && rightSv) return compareSemVer(rightSv, leftSv)
  if (leftSv) return -1
  if (rightSv) return 1
  return left === right ? 0 : right > left ? 1 : -1
}

function isVersionOutdated(version: string | null, latestVersion: string | null): boolean | null {
  if (!version || !latestVersion) return null
  try {
    return compareSemVer(parseSemVer(version), parseSemVer(latestVersion)) < 0
  } catch {
    return null
  }
}

/**
 * Computes deduplicated CoWorker Desktop installation version distribution
 * matching Python `build_desktop_version_statistics`.
 */
export function buildDesktopVersionStatistics(
  registrations: readonly CommunicateRegistration[],
  liveParticipantIds: Set<string>,
  latestVersion: string | null,
): DesktopVersionStatistics {
  const byDesktop = new Map<string, CommunicateRegistration[]>()
  for (const reg of registrations) {
    if (reg.kind !== 'coworker-desktop') continue
    const desktopId = desktopIdFromRegistration(reg)
    if (!desktopId) continue
    const list = byDesktop.get(desktopId) ?? []
    list.push(reg)
    byDesktop.set(desktopId, list)
  }

  const installations: Array<{ version: string | null; active: boolean }> = []
  for (const group of byDesktop.values()) {
    const activeRegs = group.filter((r) => liveParticipantIds.has(r.participant_id))
    const pool = activeRegs.length > 0 ? activeRegs : group
    let rep = pool[0]!
    for (const candidate of pool.slice(1)) {
      if (candidate.last_registered_at > rep.last_registered_at) rep = candidate
    }
    const ver = String(rep.metadata['desktop_version'] ?? '').trim() || null
    installations.push({ version: ver, active: activeRegs.length > 0 })
  }

  const counts = new Map<string | null, DesktopVersionCount>()
  for (const inst of installations) {
    let entry = counts.get(inst.version)
    if (!entry) {
      entry = {
        version: inst.version,
        desktops: 0,
        active_desktops: 0,
        outdated: isVersionOutdated(inst.version, latestVersion),
      }
      counts.set(inst.version, entry)
    }
    entry.desktops += 1
    if (inst.active) entry.active_desktops += 1
  }

  const versions = [...counts.values()].sort((a, b) => compareVersionsDesc(a.version, b.version))
  return {
    latest_version: latestVersion,
    total_desktops: installations.length,
    active_desktops: installations.filter((i) => i.active).length,
    outdated_desktops: versions
      .filter((v) => v.outdated === true)
      .reduce((acc, v) => acc + v.desktops, 0),
    unknown_version_desktops: versions
      .filter((v) => v.version === null)
      .reduce((acc, v) => acc + v.desktops, 0),
    versions,
  }
}

/**
 * Pushes a `check_desktop_update` event to each online desktop that supports
 * `desktop_update_push` and is running an older (or unspecified) version than `version`.
 */
export function enqueueDesktopUpdateChecks(
  streamHub: StreamHub,
  version: string,
): { eligible: number; enqueued: number } {
  const liveIds = new Set(streamHub.connectedParticipants())
  const desktops = new Map<string, string>()
  for (const reg of streamHub.registrationRecords()) {
    if (reg.kind !== 'coworker-desktop') continue
    const capabilities = reg.metadata['capabilities']
    if (!Array.isArray(capabilities) || !capabilities.includes('desktop_update_push')) {
      continue
    }
    if (!liveIds.has(reg.participant_id)) continue
    const desktopId = desktopIdFromRegistration(reg)
    const currentVersion = String(reg.metadata['desktop_version'] ?? '').trim()
    if (!desktopId || (currentVersion && !isNewerVersion(version, currentVersion))) {
      continue
    }
    if (!desktops.has(desktopId)) {
      desktops.set(desktopId, reg.participant_id)
    }
  }

  let enqueued = 0
  for (const participantId of desktops.values()) {
    const ok = streamHub.send(participantId, {
      type: 'chat.reply',
      content: '',
      extra: {
        operation: 'check_desktop_update',
        request_id: `req_${randomBytes(9).toString('base64url')}`,
        published_version: version,
      },
    })
    if (ok) enqueued += 1
  }
  return { eligible: desktops.size, enqueued }
}
