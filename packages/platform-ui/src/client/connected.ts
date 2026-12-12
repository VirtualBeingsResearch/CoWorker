/*
 * How a page holds several accounts: its own host's session, and one on each
 * other platform the person signs in to from here.
 *
 * The page's own session is kept where it always was. Another platform's is
 * kept under a key of its own, with the platform's address in it, so that
 * nothing of one touches another. A sign-in to another platform begins here
 * and ends here: the browser leaves for that platform's provider with this
 * page's address as the one to come back to.
 */
import {
  ConnectedAccountRegistry,
  DEFAULT_REMOTE_CLIENT,
  type KeptHost,
  type Session,
} from './accounts.js'
import { redirectUriOf, WebSignIn, type Keep, type Where } from './signIn.js'

/** What a page needs to sign in and to keep what it was given: where it is, and two places to keep things. */
export interface Page {
  where: Where
  /** Kept across visits. */
  keep: Keep
  /** Kept for this visit only: a sign-in begun. */
  pending: Keep
  /** The client the page's own host was told about; the one the page says it is, in its own `<head>`. */
  clientId: string
}

/** The key a platform's session is kept under. The page's own is kept under the one key it always was. */
export const sessionKey = (origin: string): string => `coworker.platform.session:${origin}`
const pendingKey = (origin: string): string => `coworker.platform.signin:${origin}`
const turnKey = (origin: string): string => `coworker.platform.renew:${origin}`

/** A sign-in as the registry holds a session. */
const held = (signIn: WebSignIn): Session => ({
  bearer: signIn,
  signInAgain: () => signIn.begin('login'),
  signOut: () => signIn.signOut(),
  resume: () => signIn.resume(),
  pending: () => signIn.pending(),
})

/** The page's own session on its own host. */
export const homeSession = (page: Page): Session =>
  held(
    new WebSignIn({
      where: page.where,
      keep: page.keep,
      pending: page.pending,
      clientId: page.clientId,
    }),
  )

/**
 * A session on another platform, to be signed in to from this page. The
 * provider and the tokens are that platform's; the page that comes back to
 * and keeps them is this one. A session that runs out is not signed in again
 * behind the person's back: the page stays, and says so.
 */
export const remoteSession = (page: Page, host: KeptHost): Session => {
  const signIn = new WebSignIn({
    where: { ...page.where, origin: host.origin },
    keep: page.keep,
    pending: page.pending,
    clientId: host.client_id ?? DEFAULT_REMOTE_CLIENT,
    redirectUri: redirectUriOf(page.where),
    keepKey: sessionKey(host.origin),
    pendingKey: pendingKey(host.origin),
    lockName: turnKey(host.origin),
    runOut: 'refuse',
  })
  return held(signIn)
}

/** Every account a page is connected as, with the platforms it was connected on before kept. */
export const pageAccounts = (page: Page): ConnectedAccountRegistry =>
  new ConnectedAccountRegistry({
    keep: page.keep,
    home: homeSession(page),
    remote: (host) => remoteSession(page, host),
  })

export { DEFAULT_REMOTE_CLIENT }
