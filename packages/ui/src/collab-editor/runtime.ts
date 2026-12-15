import type { Extensions, Node as TiptapNode } from '@tiptap/core'
import type { Node as PMNode, Schema } from '@tiptap/pm/model'
import type { Plugin } from '@tiptap/pm/state'
import type * as Y from 'yjs'

export type DocExtension = Extensions[number]
export type SuggestionPolicy = (kind: 'insert' | 'delete', suggestionId: string) => boolean

export type ParsedCanonicalUri =
  | {
      kind: 'object'
      module: string
      space_id: string
      object_id: string
      anchor?: unknown
    }
  | { kind: 'space'; space_id: string }
  | { kind: 'project'; space_id: string; project_id: string }
  | { kind: 'proposal'; space_id: string; proposal_id: string }

export interface CollabProvider {
  readonly isSynced: boolean
  readonly awareness: unknown
  setAwarenessField(name: string, value: unknown): void
  destroy(): void
}

export interface ConnectProviderOptions {
  uri: string
  document: Y.Doc
  onSynced?: () => void
  onAuthenticationFailed?: () => void
  onStatus?: (event: { status: string }) => void
  onStateless?: (event: { payload: string }) => void
  onUnsyncedChanges?: (event: { number: number }) => void
  onClose?: (event: { event?: { code?: number } }) => void
}

/**
 * Everything the collaborative editor needs from its host. The host injects
 * the schema, block plugins, canonical-URI parser, block converters, mark
 * names and the Hocuspocus provider factory.
 */
export interface CollabEditorRuntime {
  schema: Schema
  schemaExtensions(options: {
    imageExtension: DocExtension
    codeBlockExtension: DocExtension
  }): Extensions
  blockPlugins: readonly Plugin[]
  documentFragment: string
  schemaVersion: number
  schemaVersionParam: string
  schemaUpgradeCode: number
  schemaUpgradeRequired: string
  suggestionMarks: { insert: string; delete: string }
  suggestionPolicy: SuggestionPolicy
  blocksFromMarkdown(markdown: string, schema: Schema): PMNode[]
  textUnder(node: PMNode, policy: SuggestionPolicy): string
  parseCanonicalUri(raw: string): ParsedCanonicalUri | null
  safeHref(href: string | null | undefined): string | null
  imageBase: TiptapNode
  codeBlockBase: TiptapNode
  codeBlockLanguages: readonly string[]
  fetchFile(spaceId: string, objectId: string): Promise<Response>
  connectProvider(options: ConnectProviderOptions): Promise<CollabProvider> | CollabProvider
}
