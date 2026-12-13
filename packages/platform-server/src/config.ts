/**
 * What the server is told, and only by the environment it starts in.
 *
 * No default quietly makes this host reachable, unsealed or open to sign-ups
 * from outside. It listens on `127.0.0.1` until told otherwise, seals what it
 * keeps under a secret it refuses to start without, and lets an outside login
 * open an account only when that is said outright.
 *
 * Everything that is wrong is said at once: an operator reads one list
 * instead of failing three times over.
 */
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { deriveSealingKey } from '@coworker/platform-core'
import {
  BOOTSTRAP_TOKEN_MIN_LENGTH,
  parseOutsideProviders,
  type OutsideProvider,
} from '@coworker/platform-core/host'
import type { S3BlobOptions } from '@coworker/platform-storage-pg'

export const DEFAULT_LISTEN = '127.0.0.1:3000'
export const PLATFORM_CONFIG_FILENAME = 'platform_config.json'
/** The client the server's own single-page interface is, at its own provider. */
export const DEFAULT_WEB_CLIENT_ID = 'platform-web'
/** A sealing secret is never stretched, so it is long to begin with. */
export const SEALING_SECRET_MIN_BYTES = 32

export class ConfigError extends Error {
  constructor(readonly problems: readonly string[]) {
    super(
      `The platform server was not told how to start:\n${problems.map((problem) => `  - ${problem}`).join('\n')}`,
    )
    this.name = 'ConfigError'
  }
}

export type StoreChoice =
  | { kind: 'sqlite'; file: string }
  /** `schema` keeps the platform's tables in a schema of their own, in a database it shares with something else. */
  | { kind: 'postgres'; url: string; schema?: string }

export type BlobChoice =
  | { kind: 'local'; dir: string }
  | ({
      kind: 's3'
      /** Makes the bucket when the store has none. */ create: boolean
    } & S3BlobOptions)

export interface ServerConfig {
  /** The `http(s)://` address this host is reached at, with nothing after the host. The issuer of its tokens. */
  publicUrl: string
  listen: { host: string; port: number }
  /** Where the `im-proto` identity is kept, and the database when it is SQLite. */
  dataDir: string
  store: StoreChoice
  blobs: BlobChoice
  /** Drawn from the secret. Seals what is kept sealed. */
  sealingKey: Uint8Array
  /** The domain accounts opened here are named by. */
  hostDomain: string
  signup: 'open' | 'closed'
  bootstrapToken?: string
  providers: readonly OutsideProvider[]
  /** Where an outside provider may be reached: a private network only by its host names, never by address. */
  outbound: { allowedHosts: readonly string[]; ca?: Buffer }
  limits: { maxFileBytes?: number; maxSpaceBytes?: number }
  /** The built single-page client. Without it, the server answers its API and nothing else. */
  webDir?: string
  corsOrigins: readonly string[]
  webClient: { client_id: string; redirect_uris: readonly string[] }
}

const DOMAIN = /^[A-Za-z0-9](?:[A-Za-z0-9_.-]{0,251}[A-Za-z0-9])?$/
const BUCKET = /^[a-z0-9][a-z0-9.-]{0,61}[a-z0-9]$/
const LISTEN = /^(?:([^:[\]\s]+)|(\[[^\]]+\])):(\d{1,5})$/
const POSTGRES = /^postgres(?:ql)?:\/\/\S+$/
const SCHEMA_NAME = /^[a-z_][a-z0-9_]*$/
const ON = ['1', 'true', 'yes', 'on']
const OFF = ['0', 'false', 'no', 'off']

const isLoopback = (hostname: string): boolean =>
  hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]' || hostname === '::1'

export interface PersistedPlatformConfig {
  public_url?: string
  host_domain?: string
  sealing_secret?: string
  database_url?: string
  database_schema?: string
  signup?: 'open' | 'closed'
  oauth_providers?: OutsideProvider[]
  web_dir?: string
  initialized_at?: string
}

export function platformConfigPath(dataDir: string): string {
  return path.join(dataDir, PLATFORM_CONFIG_FILENAME)
}

export function loadPersistedConfig(dataDir: string): PersistedPlatformConfig | null {
  const file = platformConfigPath(dataDir)
  if (!existsSync(file)) return null
  const raw = readFileSync(file, 'utf8')
  const parsed: unknown = JSON.parse(raw)
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new ConfigError([`${file} must contain a JSON object.`])
  }
  return parsed as PersistedPlatformConfig
}

export async function savePersistedConfig(
  dataDir: string,
  config: PersistedPlatformConfig,
): Promise<string> {
  await mkdir(dataDir, { recursive: true })
  const file = platformConfigPath(dataDir)
  const tmp = `${file}.tmp.${process.pid}.${Date.now()}`
  await writeFile(tmp, `${JSON.stringify(config, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
  await rename(tmp, file)
  return file
}

export function resolveListenAndDataDir(
  env: NodeJS.ProcessEnv,
  options: { cwd?: string } = {},
): { listen: { host: string; port: number }; dataDir: string } {
  const cwd = options.cwd ?? process.cwd()
  const where = env['PLATFORM_LISTEN']?.trim() || DEFAULT_LISTEN
  const parts = LISTEN.exec(where)
  if (!parts || Number(parts[3]) > 65_535) {
    throw new ConfigError([`PLATFORM_LISTEN is <host>:<port>, not ${JSON.stringify(where)}.`])
  }
  return {
    listen: { host: parts[1] ?? parts[2]!, port: Number(parts[3]) },
    dataDir: path.resolve(cwd, env['PLATFORM_DATA_DIR']?.trim() || 'data'),
  }
}

/**
 * Merges environment variables with persisted UI setup config.
 * Explicit environment variables always take precedence and are marked as locked
 * so operators using Docker/GitOps never experience silent configuration drift.
 */
export function mergeEnvWithPersisted(
  env: NodeJS.ProcessEnv,
  persisted: PersistedPlatformConfig | null,
): { mergedEnv: NodeJS.ProcessEnv; envLocked: Set<string> } {
  const mergedEnv: NodeJS.ProcessEnv = { ...env }
  const envLocked = new Set<string>()
  const lockIfEnv = (key: string, fallback: string | undefined): void => {
    const fromEnv = env[key]?.trim()
    if (fromEnv) {
      envLocked.add(key)
      return
    }
    if (fallback !== undefined && fallback !== '') mergedEnv[key] = fallback
  }
  lockIfEnv('PLATFORM_PUBLIC_URL', persisted?.public_url)
  lockIfEnv('PLATFORM_HOST_DOMAIN', persisted?.host_domain)
  lockIfEnv('PLATFORM_SEALING_SECRET', persisted?.sealing_secret)
  lockIfEnv('PLATFORM_DATABASE_URL', persisted?.database_url)
  lockIfEnv('PLATFORM_DATABASE_SCHEMA', persisted?.database_schema)
  lockIfEnv('PLATFORM_SIGNUP', persisted?.signup)
  lockIfEnv(
    'PLATFORM_OAUTH_PROVIDERS',
    persisted?.oauth_providers ? JSON.stringify(persisted.oauth_providers) : undefined,
  )
  lockIfEnv('PLATFORM_WEB_DIR', persisted?.web_dir)
  return { mergedEnv, envLocked }
}

export function readConfig(
  env: NodeJS.ProcessEnv,
  options: { cwd?: string; allowExistingAccounts?: boolean } = {},
): ServerConfig {
  const cwd = options.cwd ?? process.cwd()
  const problems: string[] = []
  const say = (problem: string): void => void problems.push(problem)
  /** A variable's text, or `undefined` when it is absent or blank. */
  const text = (name: string): string | undefined => {
    const raw = env[name]?.trim()
    return raw ? raw : undefined
  }
  /** A variable read as on or off. Anything else is a problem, and not a guess. */
  const flag = (name: string): boolean | undefined => {
    const raw = text(name)?.toLowerCase()
    if (raw === undefined || raw === '') return undefined
    if (ON.includes(raw)) return true
    if (OFF.includes(raw)) return false
    say(`${name} is 1 or 0, not ${JSON.stringify(env[name]?.trim())}.`)
    return undefined
  }
  /** A variable read as a whole number no smaller than `min`. */
  const count = (name: string, min: number): number | undefined => {
    const raw = text(name)
    if (raw === undefined) return undefined
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw)) || Number(raw) < min) {
      say(`${name} is a whole number no smaller than ${min}, not ${JSON.stringify(raw)}.`)
      return undefined
    }
    return Number(raw)
  }
  /**
   * An `http(s)://` address with nothing after its host. `secure` asks for
   * `https:` — except on this machine, where a provider may be tried out.
   */
  const address = (name: string, raw: string | undefined, secure = false): string | undefined => {
    if (raw === undefined) return undefined
    let url: URL
    try {
      url = new URL(raw)
    } catch {
      say(`${name} is an ${secure ? 'https' : 'http(s)'} address, not ${JSON.stringify(raw)}.`)
      return undefined
    }
    const scheme = url.protocol.slice(0, -1)
    if (scheme !== 'http' && scheme !== 'https') {
      say(
        `${name} is an ${secure ? 'https' : 'http or https'} address, not ${JSON.stringify(raw)}.`,
      )
      return undefined
    }
    if (secure && scheme === 'http' && !isLoopback(url.hostname)) {
      // A token sent over plain HTTP is read on the way, except to this machine.
      say(`${name} is an https:// address, not ${JSON.stringify(raw)}.`)
      return undefined
    }
    if (url.username || url.password || url.search || url.hash || url.pathname !== '/') {
      say(
        `${name} is the address itself, with no path, query or credentials after the host: ${JSON.stringify(raw)}.`,
      )
      return undefined
    }
    return url.origin
  }
  const list = (name: string): string[] =>
    (text(name) ?? '')
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean)

  // ---- Where it is and where it listens -------------------------------------

  const publicUrl = address('PLATFORM_PUBLIC_URL', text('PLATFORM_PUBLIC_URL'))
  if (text('PLATFORM_PUBLIC_URL') === undefined)
    say('PLATFORM_PUBLIC_URL is required: the http(s):// address this host is reached at.')

  let listen: ServerConfig['listen'] = { host: '127.0.0.1', port: 3000 }
  const where = text('PLATFORM_LISTEN') ?? DEFAULT_LISTEN
  const parts = LISTEN.exec(where)
  if (!parts || Number(parts[3]) > 65_535)
    say(`PLATFORM_LISTEN is <host>:<port>, not ${JSON.stringify(where)}.`)
  else listen = { host: parts[1] ?? parts[2]!, port: Number(parts[3]) }

  // ---- What it keeps --------------------------------------------------------

  const dataDir = path.resolve(cwd, text('PLATFORM_DATA_DIR') ?? 'data')
  const sqlite: StoreChoice = { kind: 'sqlite', file: path.join(dataDir, 'platform.db') }
  const databaseUrl = text('PLATFORM_DATABASE_URL')
  let store: StoreChoice = sqlite
  if (databaseUrl !== undefined) {
    if (POSTGRES.test(databaseUrl)) store = { kind: 'postgres', url: databaseUrl }
    else
      say(
        `PLATFORM_DATABASE_URL starts with postgres:// or postgresql://, not ${JSON.stringify(databaseUrl)}.`,
      )
  }
  const schema = text('PLATFORM_DATABASE_SCHEMA')
  if (schema !== undefined) {
    if (databaseUrl === undefined || !SCHEMA_NAME.test(schema))
      say(
        `PLATFORM_DATABASE_SCHEMA is a name of lowercase letters, digits and underscores, set with PLATFORM_DATABASE_URL, not ${JSON.stringify(schema)}.`,
      )
    else store = { kind: 'postgres', url: databaseUrl!, schema }
  }

  let blobs: BlobChoice = { kind: 'local', dir: path.join(dataDir, 'blobs') }
  const driver = text('PLATFORM_BLOB_DRIVER') ?? 'local'
  if (driver === 's3') {
    const bucket = text('PLATFORM_S3_BUCKET')
    const accessKeyId = text('PLATFORM_S3_ACCESS_KEY')
    const secretAccessKey = text('PLATFORM_S3_SECRET_KEY')
    const endpoint = address('PLATFORM_S3_ENDPOINT', text('PLATFORM_S3_ENDPOINT'))
    if (text('PLATFORM_S3_ENDPOINT') === undefined)
      say('PLATFORM_S3_ENDPOINT is required when blobs are kept in S3.')
    if (databaseUrl === undefined)
      say(
        'PLATFORM_BLOB_DRIVER is s3 only with PLATFORM_DATABASE_URL: what is kept of a Space belongs with the database that names it.',
      )
    if (bucket === undefined) say('PLATFORM_S3_BUCKET is required when blobs are kept in S3.')
    else if (!BUCKET.test(bucket))
      say(`PLATFORM_S3_BUCKET is a bucket name, not ${JSON.stringify(bucket)}.`)
    if (accessKeyId === undefined)
      say('PLATFORM_S3_ACCESS_KEY is required when blobs are kept in S3.')
    if (secretAccessKey === undefined)
      say('PLATFORM_S3_SECRET_KEY is required when blobs are kept in S3.')
    if (endpoint && bucket && accessKeyId !== undefined && secretAccessKey !== undefined)
      blobs = {
        kind: 's3',
        endpoint,
        bucket,
        accessKeyId,
        secretAccessKey,
        create: flag('PLATFORM_S3_CREATE_BUCKET') ?? false,
        ...(text('PLATFORM_S3_REGION') ? { region: text('PLATFORM_S3_REGION') } : {}),
        // A self-hosted store names its bucket in the path; AWS names it in the host.
        forcePathStyle: flag('PLATFORM_S3_PATH_STYLE') ?? true,
      }
  } else if (driver !== 'local')
    say(`PLATFORM_BLOB_DRIVER is local or s3, not ${JSON.stringify(driver)}.`)

  // ---- What seals, names and lets in ----------------------------------------

  let sealingKey: Uint8Array = new Uint8Array(SEALING_SECRET_MIN_BYTES)
  const sealing = text('PLATFORM_SEALING_SECRET')
  if (sealing === undefined)
    say(
      'PLATFORM_SEALING_SECRET is required: at least 32 bytes, and the same on every start — what it sealed cannot be read under another.',
    )
  else if (Buffer.byteLength(sealing, 'utf8') < SEALING_SECRET_MIN_BYTES)
    say(`PLATFORM_SEALING_SECRET is at least ${SEALING_SECRET_MIN_BYTES} bytes long.`)
  else sealingKey = deriveSealingKey(sealing)

  const hostDomain =
    text('PLATFORM_HOST_DOMAIN') ?? (publicUrl ? new URL(publicUrl).hostname : 'platform.invalid')
  if (!DOMAIN.test(hostDomain))
    say(
      `PLATFORM_HOST_DOMAIN is a domain, not ${JSON.stringify(hostDomain)}. It is the host of PLATFORM_PUBLIC_URL when left out.`,
    )

  const asked = text('PLATFORM_SIGNUP') ?? 'closed'
  if (asked !== 'open' && asked !== 'closed')
    say(`PLATFORM_SIGNUP is open or closed, not ${JSON.stringify(asked)}.`)
  const signup: ServerConfig['signup'] = asked === 'open' ? 'open' : 'closed'

  const bootstrapToken = text('PLATFORM_BOOTSTRAP_TOKEN')
  if (bootstrapToken !== undefined && bootstrapToken.length < BOOTSTRAP_TOKEN_MIN_LENGTH)
    say(
      `PLATFORM_BOOTSTRAP_TOKEN is at least ${BOOTSTRAP_TOKEN_MIN_LENGTH} characters, so that it cannot be guessed while it still opens anything.`,
    )

  const limits: ServerConfig['limits'] = {}
  const maxFileBytes = count('PLATFORM_MAX_FILE_BYTES', 1)
  const maxSpaceBytes = count('PLATFORM_MAX_SPACE_BYTES', 1)
  if (maxFileBytes !== undefined) limits.maxFileBytes = maxFileBytes
  if (maxSpaceBytes !== undefined) limits.maxSpaceBytes = maxSpaceBytes

  // ---- Who may be reached, and who may sign in -------------------------------

  const outbound: ServerConfig['outbound'] = {
    allowedHosts: list('PLATFORM_OUTBOUND_ALLOWED_HOSTS'),
  }
  const caFile = text('PLATFORM_OUTBOUND_CA_FILE')
  if (caFile !== undefined) {
    try {
      const pem = readFileSync(path.resolve(cwd, caFile))
      if (!pem.includes('-----BEGIN CERTIFICATE-----'))
        say(`PLATFORM_OUTBOUND_CA_FILE holds PEM certificates, not ${JSON.stringify(caFile)}.`)
      else outbound.ca = pem
    } catch {
      say(`PLATFORM_OUTBOUND_CA_FILE cannot be read: ${JSON.stringify(caFile)}.`)
    }
  }

  // Each problem names the variable and the entry it is in.
  const providers = parseOutsideProviders(text('PLATFORM_OAUTH_PROVIDERS') ?? '[]', (problem) =>
    say(`PLATFORM_OAUTH_PROVIDERS: ${problem}`),
  )

  if (!options.allowExistingAccounts && providers.length === 0 && bootstrapToken === undefined)
    say(
      'Nobody could sign in: give PLATFORM_BOOTSTRAP_TOKEN, which opens the first account, or PLATFORM_OAUTH_PROVIDERS, an outside login.',
    )

  // ---- What a browser is given ----------------------------------------------

  const webDir = text('PLATFORM_WEB_DIR')
  const corsOrigins = list('PLATFORM_CORS_ORIGINS').flatMap((raw) => {
    const origin = address('PLATFORM_CORS_ORIGINS', raw, true)
    return origin ? [origin] : []
  })
  const redirectUris = list('PLATFORM_WEB_REDIRECT_URI').flatMap((raw) => {
    const url = URL.canParse(raw) ? new URL(raw) : undefined
    if (
      !url ||
      (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopback(url.hostname))) ||
      url.username ||
      url.password ||
      url.href.includes('?') ||
      url.href.includes('#')
    ) {
      say(
        `PLATFORM_WEB_REDIRECT_URI requires an HTTPS URL (HTTP only on loopback), without credentials, query or fragment: ${JSON.stringify(raw)}.`,
      )
      return []
    }
    return [url.href]
  })

  if (problems.length) throw new ConfigError(problems)

  const origin = publicUrl ?? 'http://platform.invalid'
  return {
    publicUrl: origin,
    listen,
    dataDir,
    store,
    blobs,
    sealingKey,
    hostDomain,
    signup,
    ...(bootstrapToken === undefined ? {} : { bootstrapToken }),
    providers,
    outbound,
    limits,
    ...(webDir === undefined ? {} : { webDir: path.resolve(cwd, webDir) }),
    corsOrigins: [...new Set(corsOrigins)],
    webClient: {
      client_id: text('PLATFORM_WEB_CLIENT_ID') ?? DEFAULT_WEB_CLIENT_ID,
      redirect_uris: [...new Set([`${origin}/`, ...redirectUris])],
    },
  }
}
