/**
 * How the CoWorker reaches a collaboration platform: through a host in this
 * process, or over HTTPS at a host it holds an account on.
 *
 * Either way it is the platform's own action catalog that answers — the same
 * `<action>` on the same canonical address (`space:…`, `obj:…`, `project:…`,
 * `proposal:…`) that a browser calls — so that the router above it says the
 * same thing wherever the platform is.
 */
/** One thing asked of the platform, for the CoWorker's own account. */
export interface PlatformCall {
  /** The canonical address it is asked of. */
  target: string
  /** Left out, the platform is asked what may be done there. */
  action?: string
  input?: Record<string, unknown>
}

export interface PlatformTransport {
  /** Carries out one action, and answers what the platform answered, in data. */
  run(call: PlatformCall): Promise<unknown>
  /** Where calls go, as a traffic record names it: `local`, or the host's address. */
  readonly where: string
}

/** A refusal as the platform said it: its code, and what it added to it. */
export class PlatformRefused extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
    readonly details: unknown = undefined,
  ) {
    super(code)
    this.name = 'PlatformRefused'
  }
}

/** A call the platform did not answer at all: the host is elsewhere, and did not respond. */
export class PlatformUnreachable extends Error {
  constructor(
    readonly host: string,
    readonly timeoutMs: number,
  ) {
    super('upstream_unreachable')
    this.name = 'PlatformUnreachable'
  }
}

const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}

/** Folds a platform error envelope into a refusal. Anything else is the platform's own word for it. */
export function refusedOf(status: number, body: unknown): PlatformRefused {
  const error = record(record(body)['error'])
  return new PlatformRefused(
    typeof error['code'] === 'string'
      ? error['code']
      : status === 401
        ? 'unauthorized'
        : 'internal_error',
    status,
    error['details'],
  )
}

export interface HttpsPlatformTransportOptions {
  /**
   * The host's address, `https://…` — or `http://` to this machine alone,
   * where nothing can read the token on its way — with nothing after the host.
   */
  url: string
  /** The CoWorker's access token for that host. */
  token: () => Promise<string | undefined>
  fetch?: typeof fetch
  now?: () => number
  /** How long a call waits for the host before it is called unreachable. */
  timeoutMs?: number
}

export const PLATFORM_TIMEOUT_MS = 5_000
/** The status of a failure whose code the host did not name. */
const PLATFORM_ERROR_STATUS_FALLBACK = 500
const ON_THIS_MACHINE = new Set(['127.0.0.1', 'localhost', '[::1]', '::1'])

/** Where a platform host is reached at, as the CoWorker's token may be sent to it. */
function platformAddress(said: string): string {
  let url: URL | undefined
  try {
    url = new URL(said)
  } catch {
    url = undefined
  }
  // A token goes with every call: plain HTTP is for a host on this machine, and nowhere else.
  const here = url?.protocol === 'http:' && ON_THIS_MACHINE.has(url.hostname)
  if (!url || (url.protocol !== 'https:' && !here))
    throw new Error(
      'A platform host is reached at an https:// address, or at http:// on this machine alone.',
    )
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (url.pathname !== '/' && url.pathname !== '')
  )
    throw new Error(
      'A platform host is reached at its address alone, with no path, query or credentials in it.',
    )
  return url.origin
}

/** Reaches a host over HTTPS, as any client of the platform does. */
export function httpsPlatformTransport(options: HttpsPlatformTransportOptions): PlatformTransport {
  const origin = platformAddress(options.url)
  const call = options.fetch ?? fetch
  const now = options.now ?? (() => Date.now())
  const timeoutMs = options.timeoutMs ?? PLATFORM_TIMEOUT_MS

  const send = async (path: string, init: { method: 'GET' | 'POST'; body?: string }) => {
    const token = await options.token()
    if (!token) throw new PlatformRefused('unauthorized', 401)
    const startedAt = now()
    let response: Response
    try {
      response = await call(`${origin}${path}`, {
        method: init.method,
        headers: {
          authorization: `Bearer ${token}`,
          ...(init.body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(init.body === undefined ? {} : { body: init.body }),
        signal: AbortSignal.timeout(timeoutMs),
      })
    } catch (error) {
      if (error instanceof PlatformRefused) throw error
      throw new PlatformUnreachable(origin, now() - startedAt)
    }
    const text = await response.text()
    let body: unknown
    try {
      body = text ? JSON.parse(text) : {}
    } catch {
      body = {}
    }
    if (!response.ok)
      throw refusedOf(response.status, record(body)['error'] ? body : { error: body })
    return record(body)
  }

  return {
    where: origin,
    async run(call) {
      const body = await send('/platform/v1/actions', {
        method: 'POST',
        body: JSON.stringify({
          target: call.target,
          action: call.action ?? 'help',
          ...(call.input === undefined ? {} : { input: call.input }),
        }),
      })
      return body['result']
    },
  }
}

/** A host's own error as its caller reads it: the code, the status it is answered with, and what was added to it. */
export type RefusalRead = { code: string; status: number; details?: unknown }

/**
 * What a transport said when a host in this process raised: a `PlatformRefused`
 * as it is, one of the host's own errors as `read` reads it, and — for any
 * other failure — `internal_error` and none of its text, because a driver
 * error carries internals.
 */
export function raisedRefusal(
  error: unknown,
  read: (error: unknown) => RefusalRead | undefined,
): PlatformRefused {
  if (error instanceof PlatformRefused) return error
  const said = read(error)
  return said
    ? new PlatformRefused(said.code, said.status, said.details)
    : new PlatformRefused('internal_error', PLATFORM_ERROR_STATUS_FALLBACK)
}
