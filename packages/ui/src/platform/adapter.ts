import type { PlatformFailure } from './failure.js'
import type {
  ActionHelpView,
  ChatMessageView,
  ChatPageView,
  EdgeView,
  HostCapabilities,
  HostInviteView,
  ImportStatusView,
  InboxItemView,
  InboxPageView,
  MeView,
  MigrationView,
  ObjectCardView,
  ProjectionView,
  SearchAnswerView,
  SpaceTreeView,
  SpaceView,
} from './types.js'

export interface InboxQuery {
  category?: string
  unread?: boolean
  archived?: boolean
  limit?: number
}

export interface PlatformFailureLike {
  readonly status: number
  readonly code: string
  readonly message: string
  readonly details: Record<string, unknown>
  readonly requestId: string | null
}

/**
 * The data and action surface a platform view needs. A host's HTTP client,
 * a multi-account router, or a test fixture satisfies it structurally.
 */
export interface PlatformApi {
  me(): Promise<MeView>
  sessionOf(uri: string): PlatformApi
  revokeDevice(deviceId: string): Promise<void>
  setPassword(input: {
    current_password?: string
    new_password: string
  }): Promise<{ ok: boolean; has_local_password: boolean }>
  listInvites(): Promise<{ invites: HostInviteView[] }>
  createInvite(input: {
    host_role?: 'admin' | 'member'
    note?: string
    space_id?: string
    space_role?: 'admin' | 'member'
    max_uses?: number
    expires_in_hours?: number
  }): Promise<{ invite: HostInviteView; invite_url: string }>
  revokeInvite(inviteId: string): Promise<{ invite: HostInviteView }>
  capabilities(): Promise<HostCapabilities>
  inbox(query?: InboxQuery): Promise<InboxPageView>
  inboxMark(mark: 'read' | 'unread' | 'archive', ids?: string[]): Promise<void>
  help(target: string): Promise<ActionHelpView>
  run<T = Record<string, unknown>>(
    target: string,
    action: string,
    input?: Record<string, unknown>,
  ): Promise<T>
  govern(
    spaceId: string,
    action: string,
    params?: Record<string, unknown>,
  ): Promise<{ result: unknown; space: unknown }>
  tree(spaceId: string): Promise<SpaceTreeView>
  search(spaceId: string, q: string, limit: number): Promise<SearchAnswerView>
  projection(uri: string, include?: string[]): Promise<ProjectionView>
  links(uri: string): Promise<{ uri: string; edges: EdgeView[] }>
  chat(uri: string, sinceSeq?: number, limit?: number): Promise<ChatPageView>
  say(uri: string, text: string): Promise<ChatMessageView>
  cards(uris: string[]): Promise<ObjectCardView[]>
  createSpace(input: {
    name: string
    members_visible?: boolean
    modules?: string[]
    invite_coworker?: boolean
  }): Promise<{ space: SpaceView; coworker_invited?: boolean }>
  upload(
    spaceId: string,
    file: { name: string; parent_id?: string | null; type: string },
    bytes: Blob | ArrayBuffer,
  ): Promise<{ node: { node_id: string; uri: string } }>
  uploadDocImage(
    docUri: string,
    file: { name: string; type: string },
    bytes: Blob | ArrayBuffer,
  ): Promise<{ node: { node_id: string; uri: string } }>
  fileUrl(spaceId: string, nodeId: string): string
  fetchFile(spaceId: string, nodeId: string): Promise<Response>
  exportBundle(spaceId: string): Promise<{ bytes: Blob; sha256: string | null }>
  importBundle(bytes: Blob | ArrayBuffer): Promise<ImportStatusView>
  importStatus(spaceId: string): Promise<ImportStatusView>
  importCommit(spaceId: string, accounts: Record<string, string>): Promise<ImportStatusView>
  importActivate(spaceId: string): Promise<Record<string, unknown>>
  importDiscard(spaceId: string): Promise<void>
  migration(spaceId: string): Promise<MigrationView>
  migrationComplete(spaceId: string, receipt: Record<string, unknown>): Promise<MigrationView>
  migrationCancel(spaceId: string): Promise<MigrationView>
  fetch(method: string, path: string, ask?: unknown): Promise<Response>
  call<T>(method: string, path: string, ask?: unknown): Promise<T>
}

export type AccountSource = 'page' | 'remote' | 'desktop'
export type AccountState = 'unread' | 'live' | 'expired' | 'failed'

export interface PlatformAccountSession {
  signInAgain?(): Promise<void>
  signOut(): Promise<void>
}

export interface PlatformAccount {
  readonly id: string
  readonly origin: string
  readonly source: AccountSource
  readonly clientId?: string
  readonly client: PlatformApi
  readonly session: PlatformAccountSession
  me: MeView | null
  state: AccountState
  failure: PlatformFailure | null
}

/** The account registry surface the interface uses. */
export interface PlatformAccounts {
  readonly unreadable: readonly { account: PlatformAccount; failure: PlatformFailure }[]
  all(): readonly PlatformAccount[]
  home(): PlatformAccount
  find(id: string): PlatformAccount | undefined
  getSnapshot: () => readonly PlatformAccount[]
  subscribe: (listener: () => void) => () => void
  readOnce(): Promise<void>
  refresh(): Promise<void>
  candidates(spaceId: string): PlatformAccount[]
  select(spaceId: string, account: PlatformAccount): void
  inSpace(spaceId: string | null | undefined): PlatformAccount | undefined
  source(item: InboxItemView): PlatformAccount | undefined
  connect(written: string, clientId?: string): Promise<void>
  disconnect(id: string): Promise<void>
  signInAgain(id: string): Promise<void>
  inbox(query: InboxQuery, progress?: (page: InboxPageView) => void): Promise<InboxPageView>
}

/** Optional renderers a host injects so the platform module never imports another L2 module. */
export type CollabEditorRenderer = (props: Record<string, unknown>) => unknown
