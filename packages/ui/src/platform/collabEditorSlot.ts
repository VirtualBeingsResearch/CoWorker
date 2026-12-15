import type { ReactNode } from 'react'
import type { PlatformApi } from './adapter.js'
import type { SuggestionView, ThreadView } from './types.js'

/** What a document page uses after the collaborative editor has opened. */
export interface CollabEditorHandle {
  focusStart(): void
  focusAnchor?(blockId: string, from: number | null, to: number | null): void
}

/** Structural props of the host-assembled collaborative editor. */
export interface CollabEditorSlotProps {
  client: PlatformApi
  uri: string
  editable: boolean
  name: string
  accountId: string
  variant?: 'document' | 'embedded'
  toolbarHost?: HTMLElement | null
  toolbarEnd?: ReactNode
  onReady?: (handle: CollabEditorHandle | null) => void
  onOpenLink?: (uri: string) => void
  onUploadImage?: (file: File) => Promise<{ uri: string; alt?: string } | null>
  onComment?: (anchor: { block_id: string; from: number; to: number; quote_text?: string }) => void
  comments?: readonly ThreadView[]
  suggestMode?: boolean
  suggestions?: readonly SuggestionView[]
  canDecideSuggestions?: boolean
  suggestionBusy?: ReadonlySet<string>
  onDecideSuggestion?: (id: string, decision: 'accept' | 'reject') => void
  onOpenDiscussion?: () => void
}

export type RenderCollabEditor = (props: CollabEditorSlotProps) => ReactNode

/** Structural props of the host-assembled document title control. */
export interface DocumentTitleSlotProps {
  title: string
  canRename: boolean
  save: (next: string) => Promise<void>
  enterBody: () => void
}

export type RenderDocumentTitle = (props: DocumentTitleSlotProps) => ReactNode
