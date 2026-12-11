/**
 * Collaborative documents: the one schema editors and the server read a
 * document with, changes made to a document on the server, the document as
 * every collaborator reads it, and the live connection of an editor.
 *
 * Everything here is built of MIT-licensed pieces: TipTap Core's StarterKit,
 * y-prosemirror, Yjs and Hocuspocus. Nothing of it needs a DOM, so the server
 * builds the same schema and makes the same changes to a document as an
 * editor in a browser does.
 */
export * from './anchors.js'
export * from './blocks.js'
export * from './module.js'
export * from './mutex.js'
export * from './projection.js'
export * from './schema.js'
export * from './server.js'
export * from './service.js'
export * from './transform.js'
