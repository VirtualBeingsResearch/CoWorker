/*
 * Everything the interface asks of a host, in one place: the REST surface
 * under `/platform/v1`, the action catalog asked through it, and the two
 * channels' addresses.
 *
 * What comes back is data. It is put on a page as text, and never as markup.
 */
import type { Bearer } from './signIn.js'
import { API, COLLAB_PATH, EVENTS_PATH, PlatformFailure } from './protocol.js'
import type {
  ActionHelpView,
  ChatMessageView,
  ChatPageView,
  EdgeView,
  HostCapabilities,
  HostInviteView,
  ImportStatusView,
  InboxPageView,
  MeView,
  MigrationView,
  ObjectCardView,
  ProjectionView,
  SearchAnswerView,
  SpaceTreeView,
  SpaceView,
} from '../types.js'

export interface Ask {
  query?: Record<string, string | number | boolean | undefined>
  /** Sent as JSON. */
  json?: unknown
  /** Sent as it is, with `headers` saying what it is. */
  body?: BodyInit | null
  headers?: Record<string, string>
}

export interface InboxQuery {
  category?: string
  unread?: boolean
  archived?: boolean
  limit?: number
}

export interface ClientOptions {
  fetchImpl?: typeof fetch
  /** The language the person reads in, for the words the host answers with. */
  locale?: () => string
}

// A lost acknowledgement is different from a failed read, even though both use POST /actions.
const tracksWriteReceipt = (method: string, path: string, ask: Ask): boolean => {
  const action = isRecord(ask.json) ? ask.json['action'] : null
  return (
    method === 'POST' &&
    path === '/actions' &&
    typeof action === 'string' &&
    [
      'im.send',
      'proposal.approve',
      'proposal.request_changes',
      'proposal.reject',
      'work.create',
      'doc.patch_blocks',
    ].includes(action)
  )
}
const noReply = (method: string, path: string, ask: Ask) =>
  new PlatformFailure(
    0,
    tracksWriteReceipt(method, path, ask) ? 'response_lost' : 'offline',
    'offline',
  )

const newRequestId = (): string =>
  `ui_${Array.from(crypto.getRandomValues(new Uint8Array(8)), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('')}`

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** What went wrong, as the host said it. */
export const refusalOf = (
  status: number,
  body: unknown,
  requestId: string | null,
): PlatformFailure => {
  const error = isRecord(body) && isRecord(body['error']) ? body['error'] : undefined
  return new PlatformFailure(
    status,
    typeof error?.['code'] === 'string' ? error['code'] : 'not_answered',
    typeof error?.['message'] === 'string' ? error['message'] : 'not_answered',
    isRecord(error?.['details']) ? (error['details'] as Record<string, unknown>) : {},
    requestId,
  )
}

export class PlatformClient {
  private readonly fetchImpl: typeof fetch

  constructor(
    readonly bearer: Bearer,
    private readonly options: ClientOptions = {},
  ) {
    // Sent as the page's own and not as a method of this client: a browser's
    // `fetch` is refused ("Illegal invocation") when it is asked by anything
    // but the page itself, and every request would then read as offline.
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init))
  }

  /** Where the platform answers, with nothing after the host. Read each time: a desktop host tells where it is with the first session. */
  get origin(): string {
    return this.bearer.origin
  }

  /** The API of this host, as a page reaches it. */
  readonly api = (path: string): string => `${this.origin}${API}${path}`
  readonly socketOrigin = (): string => this.origin.replace(/^http/, 'ws')
  readonly eventsUrl = (): string => `${this.socketOrigin()}${EVENTS_PATH}`
  readonly collabUrl = (): string => `${this.socketOrigin()}${COLLAB_PATH}`

  /** Sends a request as the account, and gives the answer as it came. */
  async fetch(method: string, path: string, ask: Ask = {}): Promise<Response> {
    const url = new URL(this.api(path))
    for (const [name, value] of Object.entries(ask.query ?? {}))
      if (value !== undefined) url.searchParams.set(name, String(value))
    const headers: Record<string, string> = {
      authorization: `Bearer ${await this.bearer.token()}`,
      'x-request-id': newRequestId(),
      accept: 'application/json',
    }
    if (this.options.locale) headers['accept-language'] = this.options.locale()
    if (ask.json !== undefined) headers['content-type'] = 'application/json'
    Object.assign(headers, ask.headers)
    const body = ask.json !== undefined ? JSON.stringify(ask.json) : (ask.body ?? null)
    try {
      return await this.fetchImpl(url, {
        method,
        headers,
        body,
        ...(tracksWriteReceipt(method, path, ask) ? { signal: AbortSignal.timeout(20_000) } : {}),
      })
    } catch {
      // Nothing answered. Whether the network is down or the host is, the page can only say that.
      throw noReply(method, path, ask)
    }
  }

  /** Asks, and reads the answer as JSON; a refusal is thrown, as the host said it. */
  async call<T>(method: string, path: string, ask: Ask = {}): Promise<T> {
    const response = await this.fetch(method, path, ask)
    if (response.status === 204) return undefined as T
    const text = await response.text().catch(() => {
      if (!response.ok)
        throw refusalOf(response.status, undefined, response.headers.get('x-request-id'))
      throw noReply(method, path, ask)
    })
    const body: unknown = text ? safeParse(text) : undefined
    if (
      response.ok &&
      tracksWriteReceipt(method, path, ask) &&
      (!isRecord(body) || !('result' in body))
    )
      throw noReply(method, path, ask)
    if (!response.ok) throw refusalOf(response.status, body, response.headers.get('x-request-id'))
    return body as T
  }

  me(): Promise<MeView> {
    return this.call('GET', '/me')
  }

  /** The client whose session answers for an address: this one. A page connected as several accounts answers with the one that owns the address. */
  sessionOf(_uri: string): PlatformClient {
    return this
  }

  /** Withdraws one of the account's devices. Whatever signed in with it stops signing in from here on. */
  revokeDevice(deviceId: string): Promise<void> {
    return this.call('POST', `/me/devices/${encodeURIComponent(deviceId)}/revoke`)
  }

  /** Sets or replaces the current account's local sign-in password. */
  setPassword(input: {
    current_password?: string
    new_password: string
  }): Promise<{ ok: boolean; has_local_password: boolean }> {
    return this.call('POST', '/me/password', { json: input })
  }

  /** Lists host invitations (host admins only). */
  listInvites(): Promise<{ invites: HostInviteView[] }> {
    return this.call('GET', '/host-admin/invites')
  }

  /** Creates a one-time or limited-use invitation link (host admins only). */
  createInvite(input: {
    host_role?: 'admin' | 'member'
    note?: string
    space_id?: string
    space_role?: 'admin' | 'member'
    max_uses?: number
    expires_in_hours?: number
  }): Promise<{ invite: HostInviteView; invite_url: string }> {
    return this.call('POST', '/host-admin/invites', { json: input })
  }

  /** Revokes an existing host invitation (host admins only). */
  revokeInvite(inviteId: string): Promise<{ invite: HostInviteView }> {
    return this.call('DELETE', `/host-admin/invites/${encodeURIComponent(inviteId)}`)
  }

  capabilities(): Promise<HostCapabilities> {
    return this.call('GET', '/host/capabilities').then(
      (answer) => (answer as { capabilities: HostCapabilities }).capabilities,
    )
  }

  inbox(query: InboxQuery = {}): Promise<InboxPageView> {
    return this.call('GET', '/inbox', { query: { ...query } })
  }

  /** Marks notices read, unread or put away. With no ids, every notice of the account is. */
  inboxMark(mark: 'read' | 'unread' | 'archive', ids?: string[]): Promise<void> {
    return this.call('POST', `/inbox/${mark}`, { json: ids ? { inbox_ids: ids } : {} })
  }

  help(target: string): Promise<ActionHelpView> {
    return this.call('GET', '/actions/help', { query: { target } })
  }

  /** Carries out one action of the catalog. */
  run<T = Record<string, unknown>>(
    target: string,
    action: string,
    input?: Record<string, unknown>,
  ): Promise<T> {
    return this.call('POST', '/actions', {
      json: { target, action, ...(input === undefined ? {} : { input }) },
    }).then((answer) => (answer as { result: T }).result)
  }

  /** Carries out one of `im-proto`'s own `space.*` actions in the Space, as the account. */
  govern(
    spaceId: string,
    action: string,
    params: Record<string, unknown> = {},
  ): Promise<{ result: unknown; space: unknown }> {
    return this.call('POST', `/spaces/${encodeURIComponent(spaceId)}/governance`, {
      json: { action, params },
    })
  }

  tree(spaceId: string): Promise<SpaceTreeView> {
    return this.call('GET', `/spaces/${encodeURIComponent(spaceId)}/tree`)
  }

  /**
   * What a Space holds that matches `q`, across its modules, as the account
   * may see it. A word still being typed counts as the start of one.
   */
  search(spaceId: string, q: string, limit: number): Promise<SearchAnswerView> {
    return this.call('GET', '/search', {
      query: { space_id: spaceId, q, limit, prefix_last: 'true' },
    })
  }

  projection(uri: string, include?: string[]): Promise<ProjectionView> {
    return this.call('GET', '/objects/projection', {
      query: { uri, include: include?.join(',') },
    })
  }

  links(uri: string): Promise<{ uri: string; edges: EdgeView[] }> {
    return this.call('GET', '/objects/graph', { query: { uri } })
  }

  /**
   * What was said in a chat, as the host keeps it: the newest of it, or the
   * first of what came after `sinceSeq`.
   */
  chat(uri: string, sinceSeq?: number, limit?: number): Promise<ChatPageView> {
    return this.run<ChatPageView>(uri, 'im.messages', {
      ...(sinceSeq === undefined ? {} : { since_seq: sinceSeq }),
      ...(limit === undefined ? {} : { limit }),
    })
  }

  /** Says something in a chat, as the account, and answers it as it stands in the chat. */
  say(uri: string, text: string): Promise<ChatMessageView> {
    return this.run<{ message: ChatMessageView }>(uri, 'im.send', { text }).then(
      (answer) => answer.message,
    )
  }

  /** What a list of addresses names, as cards; one the account may not read says so and nothing more. */
  cards(uris: string[]): Promise<ObjectCardView[]> {
    return uris.length
      ? this.call('POST', '/objects/resolve-cards', { json: { uris } }).then(
          (answer) => (answer as { cards: ObjectCardView[] }).cards,
        )
      : Promise.resolve([])
  }

  createSpace(input: {
    name: string
    members_visible?: boolean
    modules?: string[]
    invite_coworker?: boolean
  }): Promise<{ space: SpaceView; coworker_invited?: boolean }> {
    return this.call('POST', '/spaces', { json: input })
  }

  /** Puts a file into a Space's drive, as its bytes and nothing else. */
  async upload(
    spaceId: string,
    file: { name: string; parent_id?: string | null; type: string },
    bytes: Blob | ArrayBuffer,
  ): Promise<{ node: { node_id: string; uri: string } }> {
    return this.call('POST', `/spaces/${encodeURIComponent(spaceId)}/drive/files`, {
      query: { name: file.name, parent_id: file.parent_id ?? undefined },
      body: bytes,
      headers: { 'content-type': file.type || 'application/octet-stream' },
    })
  }

  /** Puts a picture in a document's drive: the account may edit the document and the drive. */
  async uploadDocImage(
    docUri: string,
    file: { name: string; type: string },
    bytes: Blob | ArrayBuffer,
  ): Promise<{ node: { node_id: string; uri: string } }> {
    return this.call('POST', '/docs/images', {
      query: { doc_uri: docUri, name: file.name },
      body: bytes,
      headers: { 'content-type': file.type || 'application/octet-stream' },
    })
  }

  /** Where a file's content is; to fetch as the account, and not to open, as a page would need the token in its address. */
  fileUrl(spaceId: string, nodeId: string): string {
    return this.api(`/drive/${encodeURIComponent(spaceId)}/${encodeURIComponent(nodeId)}/content`)
  }

  async fetchFile(spaceId: string, nodeId: string): Promise<Response> {
    return this.fetch(
      'GET',
      `/drive/${encodeURIComponent(spaceId)}/${encodeURIComponent(nodeId)}/content`,
      {
        headers: { accept: '*/*' },
      },
    )
  }

  /** Reads a Space into a bundle, to carry to another host. From the first byte the Space is read-only here. */
  async exportBundle(spaceId: string): Promise<{ bytes: Blob; sha256: string | null }> {
    const response = await this.fetch('POST', `/spaces/${encodeURIComponent(spaceId)}/export`, {
      headers: { accept: 'application/x-tar+zstd' },
    })
    if (!response.ok)
      throw refusalOf(
        response.status,
        await safeRead(response),
        response.headers.get('x-request-id'),
      )
    return { bytes: await response.blob(), sha256: response.headers.get('x-space-bundle-sha256') }
  }

  importBundle(bytes: Blob | ArrayBuffer): Promise<ImportStatusView> {
    return this.call('POST', '/spaces/imports', {
      body: bytes,
      headers: { 'content-type': 'application/x-tar+zstd' },
    })
  }

  importStatus(spaceId: string): Promise<ImportStatusView> {
    return this.call('GET', `/spaces/imports/${encodeURIComponent(spaceId)}`)
  }

  /** `accounts` says, for an account of the bundle, which account of this host it is here. */
  importCommit(spaceId: string, accounts: Record<string, string>): Promise<ImportStatusView> {
    return this.call('POST', `/spaces/imports/${encodeURIComponent(spaceId)}/commit`, {
      json: { accounts },
    })
  }

  /** Makes the Space this host's, and gives the receipt to bring to the host it left. */
  importActivate(spaceId: string): Promise<Record<string, unknown>> {
    return this.call('POST', `/spaces/imports/${encodeURIComponent(spaceId)}/activate`)
  }

  importDiscard(spaceId: string): Promise<void> {
    return this.call('DELETE', `/spaces/imports/${encodeURIComponent(spaceId)}`)
  }

  migration(spaceId: string): Promise<MigrationView> {
    return this.call('GET', `/spaces/${encodeURIComponent(spaceId)}/migration`)
  }

  /** Brings the receipt back: from then on this host answers of the Space with where it went. */
  migrationComplete(spaceId: string, receipt: Record<string, unknown>): Promise<MigrationView> {
    return this.call('POST', `/spaces/${encodeURIComponent(spaceId)}/migration/complete`, {
      json: receipt,
    })
  }

  migrationCancel(spaceId: string): Promise<MigrationView> {
    return this.call('POST', `/spaces/${encodeURIComponent(spaceId)}/migration/cancel`)
  }
}

async function safeRead(response: Response): Promise<unknown> {
  return safeParse(await response.text())
}

function safeParse(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}
