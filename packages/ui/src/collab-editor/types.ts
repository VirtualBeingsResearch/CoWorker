/** Structural document view models shared with platform hosts. */
export interface ThreadAnchorView {
  block_id: string | null
  quote_text: string | null
  yjs_rel_start_b64: string | null
  yjs_rel_end_b64: string | null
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
  anchor?: ThreadAnchorView | null
  passage?: {
    block_id: string
    from: number | null
    to: number | null
    status: 'attached' | 'block_only' | 'orphaned'
  } | null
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
  before_markdown?: string
  after_markdown?: string
}
