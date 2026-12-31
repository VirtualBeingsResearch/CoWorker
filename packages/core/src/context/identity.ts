import fs, { existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import type { SupportedLocale } from '@coworker/contracts'
import { currentLocale, tr } from '@coworker/i18n'
import { getLogger } from '../logger.js'

const IDENTITY_FILES = {
  name: 'name.txt',
  personality: 'personality.md',
  current_location: 'current_location.txt',
} as const

const log = getLogger('core.identity')

/** Free IP geolocation endpoint Python uses; `lang` takes `zh-CN` or `en-US`. */
const IP_LOCATION_URL = 'http://ip-api.com/json/'
const IP_LOCATION_TIMEOUT_MS = 5_000

export type IdentityField = keyof typeof IDENTITY_FILES

export interface IdentitySnapshot {
  name: string
  personality: string
  currentLocation: string
  isInitialized: boolean
}

export interface IdentityLoadOptions {
  /** Skip the startup INFO log when reloading for read-only views or prompt refreshes. */
  silent?: boolean
  /** Create the identity directory if missing (default true, matching startup/update paths). */
  ensureDir?: boolean
}

interface CachedIdentityFile {
  mtimeNs: bigint
  ctimeNs: bigint
  size: bigint
  ino: bigint
  value: string
}

const MAX_PERSONALITY_CACHE_ENTRIES = 64
const personalityCache = new Map<string, CachedIdentityFile>()

function rememberPersonalityCache(fullPath: string, entry: CachedIdentityFile): void {
  if (personalityCache.has(fullPath)) {
    personalityCache.delete(fullPath)
  } else if (personalityCache.size >= MAX_PERSONALITY_CACHE_ENTRIES) {
    const oldest = personalityCache.keys().next().value
    if (oldest !== undefined) personalityCache.delete(oldest)
  }
  personalityCache.set(fullPath, entry)
}

function readOptionalIdentityFile(fullPath: string): { exists: boolean; value: string } {
  try {
    return { exists: true, value: fs.readFileSync(fullPath, 'utf8').trim() }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return { exists: false, value: '' }
    }
    throw err
  }
}

function readCachedPersonalityFile(fullPath: string): { exists: boolean; value: string } {
  let stats: fs.BigIntStats
  try {
    stats = statSync(fullPath, { bigint: true })
  } catch (err) {
    personalityCache.delete(fullPath)
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return { exists: false, value: '' }
    }
    throw err
  }
  if (!stats.isFile()) {
    // Directories or special files fall through to `readFileSync` so callers
    // still observe the exact OS error (e.g. `EISDIR` / `EPERM`).
    personalityCache.delete(fullPath)
    return readOptionalIdentityFile(fullPath)
  }
  const cached = personalityCache.get(fullPath)
  if (
    cached &&
    cached.mtimeNs === stats.mtimeNs &&
    cached.ctimeNs === stats.ctimeNs &&
    cached.size === stats.size &&
    cached.ino === stats.ino
  ) {
    rememberPersonalityCache(fullPath, cached)
    return { exists: true, value: cached.value }
  }
  const result = readOptionalIdentityFile(fullPath)
  if (!result.exists) {
    personalityCache.delete(fullPath)
    return result
  }
  rememberPersonalityCache(fullPath, {
    mtimeNs: stats.mtimeNs,
    ctimeNs: stats.ctimeNs,
    size: stats.size,
    ino: stats.ino,
    value: result.value,
  })
  return result
}

/**
 * Reads a single identity field directly from disk without creating the
 * directory or emitting a startup log line. `personality.md` is cached by its
 * stat fingerprint (`mtimeNs`/`ctimeNs`/`size`/`ino`) so unchanged prose is not
 * re-read on every request.
 */
export function readIdentityField(identityDir: string, field: IdentityField): string {
  const full = path.join(path.resolve(identityDir), IDENTITY_FILES[field])
  return (
    field === 'personality' ? readCachedPersonalityFile(full) : readOptionalIdentityFile(full)
  ).value
}

/**
 * Reads all identity fields on demand without mutating the filesystem or
 * logging. Intended for read-only API endpoints such as `/profile` and
 * `/api/admin/identity`.
 */
export function readIdentitySnapshot(identityDir: string): IdentitySnapshot {
  const dir = path.resolve(identityDir)
  const name = readOptionalIdentityFile(path.join(dir, IDENTITY_FILES.name))
  return {
    name: name.value,
    personality: readCachedPersonalityFile(path.join(dir, IDENTITY_FILES.personality)).value,
    currentLocation: readOptionalIdentityFile(path.join(dir, IDENTITY_FILES.current_location))
      .value,
    isInitialized: name.exists,
  }
}

/** Language the IP geolocation service answers in, following the runtime locale. */
function locationLookupLanguage(locale?: SupportedLocale): 'zh-CN' | 'en-US' {
  return (locale ?? currentLocale()) === 'en' ? 'en-US' : 'zh-CN'
}

/**
 * Python-compatible Identity store (`identity/name.txt`, `personality.md`,
 * `current_location.txt`).
 */
export class Identity {
  readonly dir: string
  name = ''
  personality = ''
  currentLocation = ''

  constructor(identityDir: string) {
    this.dir = path.resolve(identityDir)
  }

  get isInitialized(): boolean {
    return existsSync(path.join(this.dir, IDENTITY_FILES.name))
  }

  load(options: IdentityLoadOptions = {}): void {
    if (options.ensureDir ?? true) {
      mkdirSync(this.dir, { recursive: true })
    }
    const snap = readIdentitySnapshot(this.dir)
    this.name = snap.name
    this.personality = snap.personality
    this.currentLocation = snap.currentLocation
    if (!options.silent) {
      log.info(`Identity loaded: name='${this.name}'`)
    }
  }

  update(values: Partial<Record<IdentityField, string>>): void {
    mkdirSync(this.dir, { recursive: true })
    for (const [key, val] of Object.entries(values) as Array<[IdentityField, string | undefined]>) {
      if (val === undefined) continue
      const full = path.join(this.dir, IDENTITY_FILES[key])
      writeFileSync(full, val.trim(), 'utf8')
      if (key === 'personality') personalityCache.delete(full)
    }
    this.load()
  }

  /**
   * Infers the current city from the public IP address and records it, but
   * only while no location has been recorded yet
   * (`identity.py:detect_location`). The place names come back in the
   * runtime language. A recorded location is never overwritten, and being
   * offline or refused simply leaves the location unknown.
   *
   * Returns whether a location was recorded.
   */
  async detectLocation(
    options: { locale?: SupportedLocale; fetchImpl?: typeof fetch } = {},
  ): Promise<boolean> {
    const locationFile = path.join(this.dir, IDENTITY_FILES.current_location)
    if (existsSync(locationFile)) return false
    try {
      const url = new URL(IP_LOCATION_URL)
      url.searchParams.set('fields', 'status,city,regionName,country')
      url.searchParams.set('lang', locationLookupLanguage(options.locale))
      const fetchImpl = options.fetchImpl ?? globalThis.fetch
      const response = await fetchImpl(url, {
        signal: AbortSignal.timeout(IP_LOCATION_TIMEOUT_MS),
      })
      if (!response.ok) return false
      const data = (await response.json()) as Record<string, unknown>
      if (data['status'] !== 'success') return false
      const location = [data['country'], data['regionName'], data['city']]
        .map((part) => (typeof part === 'string' ? part.trim() : ''))
        .filter(Boolean)
        .join(' · ')
      if (!location) return false
      mkdirSync(this.dir, { recursive: true })
      writeFileSync(locationFile, location, 'utf8')
      this.currentLocation = location
      log.info(`Location detected: ${location}`)
      return true
    } catch (err) {
      // Offline, blocked or timed out: the location stays unknown.
      log.debug('IP location detection failed:', err)
      return false
    }
  }

  toSystemPromptSection(): string {
    if (!this.isInitialized) {
      return tr('identity.uninitialized')
    }
    const parts = [tr('identity.name', { name: this.name })]
    if (this.currentLocation) {
      parts.push(tr('identity.location', { location: this.currentLocation }))
    }
    if (this.personality) {
      parts.push(this.personality)
    }
    return parts.join('\n\n')
  }
}
