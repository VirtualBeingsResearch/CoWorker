/**
 * Assembles the host-specific runtime the shared collaborative editor needs.
 *
 * The editor itself lives in `@coworker/ui/collab-editor` and imports no
 * platform package. This shell supplies the document schema, block plugins,
 * canonical URI parser, converters, suggestion marks and the Hocuspocus
 * provider factory backed by the platform client.
 */
import { useMemo } from 'react'
import { HocuspocusProvider } from '@hocuspocus/provider'
import {
  CODE_BLOCK_LANGUAGES,
  DOCUMENT_FRAGMENT,
  DOC_SCHEMA_VERSION,
  PlatformCodeBlock,
  PlatformImage,
  SCHEMA_UPGRADE_CODE,
  SCHEMA_UPGRADE_REQUIRED,
  SCHEMA_VERSION_PARAM,
  SUGGESTION_DELETE,
  SUGGESTION_INSERT,
  blockIdPlugin,
  createPlatformDocSchema,
  createPlatformDocSchemaExtensions,
} from '@coworker/platform-core/doc-schema'
import { parseCanonicalUri } from '@coworker/platform-core/canonical-uri'
import { AS_IT_STANDS, blocksFromMarkdown, textUnder } from '@coworker/platform-core/doc-blocks'
import {
  CollabEditor,
  DocTitle,
  type CollabEditorRuntime,
  type CollabProvider,
  type ConnectProviderOptions,
} from '@coworker/ui/collab-editor'
import type {
  CollabEditorSlotProps,
  DocumentTitleSlotProps,
  RenderCollabEditor,
  RenderDocumentTitle,
} from '@coworker/ui/platform'
import type { PlatformClient } from './client/client.js'
import { bearerProtocol, PLATFORM_PROTOCOL } from './client/protocol.js'
import { safeHref } from './models.js'

/** What the editor needs of a client: the document's own session and its file reads. */
type EditorClient = Pick<PlatformClient, 'sessionOf' | 'fetchFile'>

async function connectProvider(
  client: EditorClient,
  options: ConnectProviderOptions,
): Promise<CollabProvider> {
  const own = client.sessionOf(options.uri)
  const desktop = own.bearer.kind === 'desktop'
  // A desktop host reads who it is from the handshake, so the token is in hand
  // before any socket is made.
  const token = desktop ? await own.bearer.token() : ''
  const url = new URL(own.collabUrl())
  url.searchParams.set(SCHEMA_VERSION_PARAM, String(DOC_SCHEMA_VERSION))
  const desktopSocket = class {
    constructor(socketUrl: string | URL) {
      return new WebSocket(socketUrl, [PLATFORM_PROTOCOL, bearerProtocol(token)])
    }
  }
  const provider = new HocuspocusProvider({
    url: url.toString(),
    name: options.uri,
    document: options.document,
    token: () => own.bearer.token(),
    ...(desktop ? { WebSocketPolyfill: desktopSocket as never } : {}),
    onSynced: () => options.onSynced?.(),
    onAuthenticationFailed: () => options.onAuthenticationFailed?.(),
    onStatus: (event) => options.onStatus?.(event),
    onStateless: (event) => options.onStateless?.(event),
    onUnsyncedChanges: (event) => options.onUnsyncedChanges?.(event),
    onClose: (event) => options.onClose?.(event),
  })
  return {
    get isSynced() {
      return provider.isSynced
    },
    get awareness() {
      return provider.awareness
    },
    setAwarenessField: (name, value) => provider.setAwarenessField(name, value),
    destroy: () => provider.destroy(),
  }
}

function runtimeOf(client: EditorClient): CollabEditorRuntime {
  return {
    schema: createPlatformDocSchema(),
    schemaExtensions: (options) => createPlatformDocSchemaExtensions(options),
    blockPlugins: [blockIdPlugin],
    documentFragment: DOCUMENT_FRAGMENT,
    schemaVersion: DOC_SCHEMA_VERSION,
    schemaVersionParam: SCHEMA_VERSION_PARAM,
    schemaUpgradeCode: SCHEMA_UPGRADE_CODE,
    schemaUpgradeRequired: SCHEMA_UPGRADE_REQUIRED,
    suggestionMarks: { insert: SUGGESTION_INSERT, delete: SUGGESTION_DELETE },
    suggestionPolicy: AS_IT_STANDS,
    blocksFromMarkdown,
    textUnder,
    parseCanonicalUri,
    safeHref,
    imageBase: PlatformImage,
    codeBlockBase: PlatformCodeBlock,
    codeBlockLanguages: CODE_BLOCK_LANGUAGES,
    fetchFile: (spaceId, objectId) => client.fetchFile(spaceId, objectId),
    connectProvider: (options) => connectProvider(client, options),
  }
}

function CollabEditorHost({
  boundClient,
  ...props
}: CollabEditorSlotProps & { boundClient: EditorClient }) {
  const runtime = useMemo(() => runtimeOf(boundClient), [boundClient])
  return <CollabEditor runtime={runtime} {...props} />
}

/**
 * Binds the routed host client in one place: its per-Space session and file
 * reads are the editor's own needs, not the wider page API.
 */
export function createCollabEditorRenderer(client: EditorClient): RenderCollabEditor {
  return (props) => <CollabEditorHost {...props} boundClient={client} />
}

export const renderDocumentTitle: RenderDocumentTitle = (props: DocumentTitleSlotProps) => (
  <DocTitle {...props} />
)
