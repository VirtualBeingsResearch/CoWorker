/**
 * The document schema version: which schema a document's text needs to be
 * read with. A document written before this column existed starts at 1.
 *
 * Matches SQLite's `0005_doc_schema`.
 */
import type { Migration } from '@coworker/platform-core'

export const docSchema: Migration = {
  id: '0005_doc_schema',
  name: 'doc_schema',
  sql: `
    ALTER TABLE documents
      ADD COLUMN IF NOT EXISTS schema_version INTEGER NOT NULL DEFAULT 1;
  `,
}
