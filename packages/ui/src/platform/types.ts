/*
 * What a host answers, as the interface reads it: the fields the interface
 * shows and no others. Everything here is data that came over the wire, and
 * is put on a page as text and never as markup.
 */

export type Json = Record<string, unknown>

/** A locale the host translates for. */
export type Locale = 'zh-CN' | 'en'

export interface AccountView {
  account_id: string
  handle: string
  home_domain: string
  /** The node this account is an account of. */
  home_platform_node_id?: string
  kind: 'human' | 'agent'
  display_name: string
  avatar_url: string | null
  status: string
  host_role?: 'admin' | 'member'
}

export interface IdentityView {
  identity_id: string
  issuer: string
  subject: string
  verified_email: string | null
  email_verified: boolean
  created_at: string
}

export interface DeviceView {
  device_id: string
  name: string
  platform: string
  last_seen_at: string | null
  created_at: string
  [field: string]: unknown
}

export interface SpaceView {
  uri: string
  space_id: string
  name: string
  host_node_id: string
  host_domain: string
  role: string
  enabled_modules: string[]
  /** Said of a Space that is on its way to another host, or has left. */
  moving?: { state: 'leaving' | 'gone'; to?: string; moved_at?: string }
}

export interface MeView {
  account: AccountView
  has_local_password?: boolean
  identities: IdentityView[]
  devices: DeviceView[]
  spaces: SpaceView[]
}

export interface HostInviteView {
  invite_id: string
  host_role: 'admin' | 'member'
  note: string | null
  space_id: string | null
  space_role: 'admin' | 'member' | null
  max_uses: number
  used_count: number
  expires_at: string | null
  revoked_at: string | null
  created_by: string
  created_at: string
}

export interface HostCapabilities {
  kind: 'standalone' | 'coworker' | 'desktop'
  public_webhooks: boolean
  oauth_issuer: string | null
  external_login: boolean
  host_admin_available?: boolean
  storage: { dialect: 'sqlite' | 'postgres'; blob: 'local' | 's3' }
  limits: { maxFileBytes: number; maxSpaceBytes: number }
}

export interface ActionParamView {
  name: string
  type: 'string' | 'number' | 'boolean' | 'object' | 'array'
  values?: string[]
  required?: boolean
}

export interface ActionHelpView {
  target: string
  kind: 'space' | 'object' | 'project' | 'proposal'
  role?: string
  permissions?: string[]
  actions: { name: string; writes: boolean; params: ActionParamView[] }[]
}

export interface SpaceInfoView {
  space_id: string
  name: string
  host_node_id: string
  host_domain: string
  enabled_modules: string[]
  role: string
  tags: { tag_id: string; name: string }[]
  members_visible: boolean
}

export interface MemberView {
  account_id: string
  role: string
  tag_ids: string[]
  node_id: string
}

export interface RoomView {
  uri: string
  room_id: string
  name: string
  kind: string
  host_node_id: string
  permissions?: string[]
}

/** One message of a chat, as the host that keeps it tells it. */
export interface ChatMessageView {
  seq: number
  /** When it was said, ISO-8601 in UTC. */
  at: string
  /** The account that said it; a speaker of another node is `<actor>@<node>`. */
  actor_id: string
  /** What the speaker is called, when the host keeps a name for it. */
  actor_name?: string
  text: string
  message_id?: string
}

/** A page of what was said in a chat. */
export interface ChatPageView {
  uri: string
  room: {
    kind: string
    name: string
    host_node_id: string
    security_tier: 'tier1_workspace' | 'tier2_e2ee'
  }
  /** The seq of the newest message the host keeps of the chat. */
  latest_seq: number | null
  /** In the order they were said: the newest of the chat, or the first of those after the seq asked of. */
  messages: ChatMessageView[]
}

/** Something in a Space that matches what was looked for. The host has already left out what the account may not see. */
export interface SearchHitView {
  module: 'im' | 'doc' | 'work' | 'drive'
  object_uri: string
  title: string
  /** When it last changed; `null` when the host keeps no such time. */
  updated_at: string | null
}

/** What one Space answers to a search: the newest first. */
export interface SearchAnswerView {
  hits: SearchHitView[]
  total: number
}

export interface DocSummaryView {
  uri: string
  doc_id: string
  title: string
  kind: string
  version: number
  updated_at: string
  /** The page this page is inside, for one that is. */
  parent_doc_id?: string | null
}

export interface ProjectView {
  uri: string
  project_id: string
  project_key: string
  name: string
  permissions?: string[]
}

export interface DriveNodeView {
  uri: string
  node_id: string
  kind: 'folder' | 'file'
  name: string
  mime_type: string | null
  size_bytes: number
  version: number
  sha256: string | null
  parent_id: string | null
  updated_at: string
  permissions?: string[]
}

export interface SpaceTreeView {
  space_id: string
  name: string
  rooms: RoomView[]
  collections: {
    collection_id: string
    name: string
    default_member_permission: string
    documents: DocSummaryView[]
  }[]
  pages: DocSummaryView[]
  projects: ProjectView[]
  drive: DriveNodeView[]
}

export interface ProjectionView {
  object_uri: string
  module: string
  version: number
  etag: string
  frontmatter: Json & {
    title?: string
    open_suggestions?: number
    version?: number
    updated_at?: string
    updated_by?: string
    access_tags?: string[]
  }
  body_markdown: string
  mode: 'full' | 'diff'
  truncated: boolean
  total_chars: number
}

export interface SuggestionView {
  suggestion_id: string
  doc_id: string
  author_id: string
  linked_uri: string | null
  proposal_id: string | null
  summary: string
  status: 'open' | 'accepted' | 'rejected'
  decided_by: string | null
  decided_at: string | null
  created_at: string
  /** How the document reads with the suggestion, and without it. */
  before_markdown?: string
  after_markdown?: string
}

export interface CommentView {
  comment_id: string
  thread_id: string
  author_id: string
  body_md: string
  created_at: string
  deleted_at: string | null
}

export interface ThreadView {
  thread: {
    thread_id: string
    status: 'open' | 'resolved'
    created_by: string
    created_at: string
    anchor?: ThreadAnchorView | null
  }
  comments: CommentView[]
  /** The anchor as the host keeps it, and where it falls in the document now. */
  anchor?: ThreadAnchorView | null
  passage?: ThreadPassageView | null
}

export interface ThreadAnchorView {
  block_id: string | null
  quote_text: string | null
  yjs_rel_start_b64: string | null
  yjs_rel_end_b64: string | null
}

export interface ThreadPassageView {
  block_id: string
  from: number | null
  to: number | null
  status: 'attached' | 'block_only' | 'orphaned'
}

export interface EdgeView {
  link_id: string
  direction: 'in' | 'out'
  relation: string
  other_uri: string
  context_snippet: string | null
  created_by: string
  created_at: string
}

export interface ExternalLinkView {
  ext_link_id: string
  provider: string
  kind: string
  external_ref: string
  title: string
  url: string
  status: string
}

export interface WorkItemView {
  uri: string
  item_id: string
  item_key: string
  project_uri: string
  body_doc_uri: string
  title: string
  status: string
  status_category: string
  priority: string
  assignee_ids: string[]
  version: number
  updated_at: string
}

export interface WorkItemDetailView {
  object_uri: string
  version: number
  frontmatter: Json & {
    key: string
    type: string
    title: string
    status: string
    status_category: string
    priority: string
    assignees: string[]
    reporter: string | null
    cycle: string | null
    tags: string[]
    pending_proposals: number
    project: string
    parent: string | null
    body_doc: string
    body_version: number
    due_at: string | null
    created_at: string
    updated_at: string
  }
  body_markdown: string
}

export interface RunView {
  run_id: string
  actor_id: string
  title: string
  status: string
  phase_label: string | null
  summary: string
  started_at: string
  finished_at: string | null
  steps?: { step_id: string; seq: number; label: string; status: string; detail: string | null }[]
}

/** A state of a project's workflow. A project may call a state something other than its id. */
export interface WorkflowStateView {
  id: string
  category: string
  name?: string | null
}

/** The states a project's items go through, and which of them lead to which. */
export interface WorkflowView {
  /** The state an item starts in. */
  initial: string
  states: WorkflowStateView[]
  transitions: Json
}

export interface ProjectInfoView {
  uri: string
  project: {
    project_id: string
    project_key: string
    name: string
    description: string
    workflow: WorkflowView
    [field: string]: unknown
  }
  cycles: {
    cycle_id: string
    name: string
    status: string
    starts_at: string | null
    ends_at: string | null
  }[]
  permissions: string[]
}

export interface ProposalView {
  uri?: string
  proposal_id: string
  title: string
  summary: string
  proposer_id: string
  primary_uri: string
  actions: Json[]
  reviewer_ids: string[]
  status: 'pending' | 'approved' | 'rejected' | 'changes_requested' | 'withdrawn'
  decided_by: string | null
  decision_note: string | null
  decided_at: string | null
  created_at: string
}

export interface GrantView {
  grant_id: string
  object_uri: string
  principal_type: 'account' | 'tag' | 'public_link'
  principal_id: string
  override_mode: 'grant' | 'restrict'
  permission: string
  expires_at: string | null
}

export type InboxCategory = 'approval' | 'assign_mention' | 'invite_system'

export interface InboxItemView {
  inbox_id: string
  space_id: string | null
  category: InboxCategory
  event_type: string
  object_uri: string
  title: string
  summary: string
  actor_id: string | null
  payload: Json
  read_at: string | null
  created_at: string
}

export interface InboxPageView {
  items: InboxItemView[]
  unread: { total: number; approval: number; assign_mention: number; invite_system: number }
}

export interface ObjectCardView {
  object_uri: string
  state: 'ok' | 'forbidden' | 'not_found'
  module?: string
  title?: string
  subtitle?: string
  status?: { label: string; tone: string }
  badges?: string[]
  security_tier?: string
}

export interface MigrationView {
  space_id: string
  state: 'here' | 'leaving' | 'gone'
  moved?: { to: string; from?: string; moved_at?: string }
}

export interface AccountSaidView {
  account_id: string
  handle: string
  home_domain: string
  display_name: string
  kind: 'human' | 'agent'
}

/** An account the bundle names, and what it will be on this host. */
export interface ImportAccountView extends AccountSaidView {
  role: 'owner' | 'admin' | 'member' | null
  /** The account of this host it will be, when that is another account; left out when it stays itself. */
  becomes: AccountSaidView | null
  /** The accounts of this host with the same handle, which may be the same person. */
  matches: readonly AccountSaidView[]
}

export interface ImportStatusView {
  space_id: string
  stage: 'staged' | 'committed'
  name: string
  from: { node_id?: string; domain?: string; public_url?: string | null }
  exported_at: string
  bundle_sha256: string
  counts: Record<string, number>
  not_carried: { table: string; reason: string }[]
  accounts: readonly ImportAccountView[]
}
