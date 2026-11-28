import { getLogger } from '@coworker/core'
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeSync,
} from 'node:fs'
import path from 'node:path'

const log = getLogger('server.startupIntent')

/**
 * Bootstrap startup intent, ported from Python `core/startup_intent.py`.
 *
 * Completing the first-run setup records why the next process starts. The next
 * start reads it to serve the reconnect proof once (so the console that issued
 * the setup can reconnect across the restart) and to begin from a clean
 * short-term snapshot; the marker is then cleared.
 */

const STARTUP_INTENT_VERSION = 1
const STARTUP_INTENT_FILENAME = 'startup_intent.json'
const RECONNECT_PROOF_RE = /^[0-9a-f]{64}$/

export interface BootstrapStartupIntent {
  reason: 'bootstrap'
  provider: string
  model: string
  reconnectProof: string
}

export function startupIntentPath(dbPath: string): string {
  return path.join(dbPath, STARTUP_INTENT_FILENAME)
}

/** Atomically record that the next process should perform a clean bootstrap start. */
export function writeBootstrapStartupIntent(
  dbPath: string,
  options: { provider: string; model: string; reconnectProof?: string },
): string {
  const target = startupIntentPath(dbPath)
  mkdirSync(path.dirname(target), { recursive: true })
  const payload: Record<string, unknown> = {
    version: STARTUP_INTENT_VERSION,
    reason: 'bootstrap',
    provider: options.provider,
    model: options.model,
  }
  if (options.reconnectProof) payload['reconnect_proof'] = options.reconnectProof
  const tmp = path.join(
    path.dirname(target),
    `.${STARTUP_INTENT_FILENAME}.${process.pid}.${Date.now()}.tmp`,
  )
  try {
    const fd = openSync(tmp, 'w')
    try {
      const bytes = Buffer.from(`${JSON.stringify(payload, null, 2)}\n`, 'utf8')
      let written = 0
      while (written < bytes.byteLength) {
        written += writeSync(fd, bytes, written)
      }
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    renameSync(tmp, target)
  } finally {
    rmSync(tmp, { force: true })
  }
  return target
}

/** Load a matching bootstrap intent, clearing malformed or stale markers. */
export function loadBootstrapStartupIntent(
  dbPath: string,
  options: { provider: string; model: string; availableProviders: ReadonlySet<string> },
): BootstrapStartupIntent | null {
  const target = startupIntentPath(dbPath)
  if (!existsSync(target)) return null
  const discard = (reason: string): null => {
    log.warn(`[startup] Discarding bootstrap startup intent: ${reason}`)
    rmSync(target, { force: true })
    return null
  }
  try {
    const payload = JSON.parse(readFileSync(target, 'utf8')) as unknown
    if (!isRecord(payload)) throw new Error('startup intent must be a JSON object')
    if (payload['version'] !== STARTUP_INTENT_VERSION) {
      throw new Error('unsupported startup intent version')
    }
    if (payload['reason'] !== 'bootstrap') throw new Error('unsupported startup intent reason')
    const provider = payload['provider']
    const model = payload['model']
    const rawProof = payload['reconnect_proof'] ?? ''
    if (typeof provider !== 'string' || typeof model !== 'string') {
      throw new Error('startup intent provider/model must be strings')
    }
    if (typeof rawProof !== 'string') {
      throw new Error('startup intent reconnect proof must be a string')
    }
    if (rawProof && !RECONNECT_PROOF_RE.test(rawProof)) {
      throw new Error('startup intent reconnect proof must be 64 lowercase hex characters')
    }
    if (
      provider !== options.provider ||
      model !== options.model ||
      !options.availableProviders.has(provider)
    ) {
      return discard('it does not match the effective model configuration')
    }
    return { reason: 'bootstrap', provider, model, reconnectProof: rawProof }
  } catch (err) {
    return discard(err instanceof Error ? err.message : String(err))
  }
}

export function clearStartupIntent(dbPath: string): void {
  rmSync(startupIntentPath(dbPath), { force: true })
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}
