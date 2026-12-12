/**
 * A browser as a test walks one: it keeps the cookies a server sets — by name
 * and by path, the way a browser does — and follows redirects one by one until
 * a test says where to stop.
 */
export class CookieJar {
  private readonly cookies: Array<{ name: string; value: string; path: string }> = []

  /** Keeps what a response set, from the address it was answered at. */
  take(response: Response, from: URL): void {
    for (const cookie of response.headers.getSetCookie()) {
      const [pair = '', ...attributes] = cookie.split(';')
      const at = pair.indexOf('=')
      const name = pair.slice(0, at).trim()
      const pathAttribute = attributes
        .map((attribute) => attribute.trim())
        .find((a) => /^path=/i.test(a))
      // Without a Path attribute a cookie belongs to the directory it was set from.
      const path = pathAttribute
        ? pathAttribute.slice(5)
        : from.pathname.replace(/\/[^/]*$/, '') || '/'
      const stored = this.cookies.findIndex((entry) => entry.name === name && entry.path === path)
      if (stored >= 0) this.cookies.splice(stored, 1)
      const value = pair.slice(at + 1).trim()
      // An empty value is how a cookie is deleted.
      if (value) this.cookies.push({ name, value, path })
    }
  }

  /** The `Cookie` header a browser would send to this address, or `undefined`. */
  header(to: URL): string | undefined {
    const sent = this.cookies
      .filter(
        ({ path }) => to.pathname === path || to.pathname.startsWith(`${path.replace(/\/$/, '')}/`),
      )
      .map(({ name, value }) => `${name}=${value}`)
      .join('; ')
    return sent || undefined
  }
}

export interface Walk {
  /** Where the walk stopped. */
  url: URL
  /** The answer there: not a redirect, or one a test asked to stop at. */
  response: Response
  text(): Promise<string>
}

/** How many redirects one walk follows before it is called a loop. */
const MAX_HOPS = 12

export interface WalkOptions extends RequestInit {
  /** Stops once this address has answered. */
  at?: (url: URL) => boolean
  /**
   * Never asks this address, and stops just short of it: a client's own
   * address, where nothing may be listening.
   */
  before?: (url: URL) => boolean
}

/**
 * Sends a request and follows its redirects, with the jar, until `at` or
 * `before` says where to stop. A redirect a test stops at is not followed.
 */
export async function walk(start: URL, jar: CookieJar, options: WalkOptions = {}): Promise<Walk> {
  const { at, before, ...init } = options
  let current = start
  let request: RequestInit = init
  // A browser asks for its language on every page it is sent to, not only the first.
  const language = new Headers(init.headers).get('accept-language')
  const navigation: RequestInit = language ? { headers: { 'accept-language': language } } : {}
  let last: Response | undefined
  for (let hops = 0; hops < MAX_HOPS; hops += 1) {
    const previous = last
    if (before?.(current) && previous)
      return { url: current, response: previous, text: () => previous.text() }
    const cookie = jar.header(current)
    const response = await fetch(current, {
      ...request,
      redirect: 'manual',
      headers: { ...request.headers, ...(cookie ? { cookie } : {}) },
    })
    jar.take(response, current)
    last = response
    if (at?.(current)) return { url: current, response, text: () => response.text() }
    await response.body?.cancel()
    const location = response.headers.get('location')
    if (!location)
      throw new Error(`Expected a redirect from ${current.pathname}, got ${response.status}`)
    current = new URL(location, current)
    // What comes after a redirect is a navigation, never the same request again.
    request = navigation
  }
  throw new Error(`More than ${MAX_HOPS} redirects`)
}

/** Stops where the provider sends the browser to sign in. */
export const atInteraction = (url: URL): boolean => url.pathname.startsWith('/oauth/interaction/')
