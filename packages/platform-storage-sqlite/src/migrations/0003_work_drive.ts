/**
 * The `work` and `drive` modules' tables: projects with their cycles and
 * work items, the views kept of them, the drive of a Space with the versions
 * of its files, the links from objects to other systems, and the endpoints by
 * which other systems report to a Space.
 *
 * PostgreSQL brings this same migration as `0003_work_drive`. Two things here
 * are SQLite's own way of what that one does otherwise: the full-text indexes
 * of work items and of drive nodes are FTS5 tables beside them, kept current
 * by triggers, and JSON is its text. `sort_rank` needs nothing said for it:
 * SQLite compares text as bytes, which is what PostgreSQL is told to do.
 */
import type { Migration } from '@coworker/platform-core'

export const workDrive: Migration = {
  id: '0003_work_drive',
  name: 'work_drive',
  sql: `
    CREATE TABLE IF NOT EXISTS projects (
      project_id   TEXT PRIMARY KEY NOT NULL,
      space_id     TEXT NOT NULL REFERENCES space_platform_configs(space_id) ON DELETE CASCADE,
      project_key  TEXT NOT NULL,
      name         TEXT NOT NULL,
      description  TEXT NOT NULL DEFAULT '',
      access_tags_json TEXT NOT NULL DEFAULT '[]',
      tag_match_mode TEXT NOT NULL DEFAULT 'any' CHECK (tag_match_mode IN ('any', 'all')),
      default_member_permission TEXT NOT NULL DEFAULT 'edit'
                    CHECK (default_member_permission IN ('view', 'comment', 'suggest', 'edit')),
      tag_permissions_json TEXT NOT NULL DEFAULT '{}',
      next_item_seq INTEGER NOT NULL DEFAULT 1,
      workflow_json TEXT NOT NULL,
      custom_schema_json TEXT NOT NULL DEFAULT '[]',
      created_by   TEXT NOT NULL REFERENCES accounts(account_id),
      created_at   TEXT NOT NULL,
      updated_at   TEXT NOT NULL,
      UNIQUE (space_id, project_key)
    );

    CREATE TABLE IF NOT EXISTS project_cycles (
      cycle_id     TEXT PRIMARY KEY NOT NULL,
      project_id   TEXT NOT NULL REFERENCES projects(project_id) ON DELETE CASCADE,
      name         TEXT NOT NULL,
      kind         TEXT NOT NULL DEFAULT 'cycle' CHECK (kind IN ('cycle', 'milestone')),
      status       TEXT NOT NULL DEFAULT 'active'
                   CHECK (status IN ('planned', 'active', 'completed')),
      starts_at    TEXT,
      ends_at      TEXT,
      created_at   TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS project_cycles_project ON project_cycles(project_id, starts_at);

    -- A work item's text is in the document it names and nowhere else.
    CREATE TABLE IF NOT EXISTS work_items (
      item_id          TEXT PRIMARY KEY NOT NULL,
      space_id         TEXT NOT NULL REFERENCES space_platform_configs(space_id) ON DELETE CASCADE,
      project_id       TEXT NOT NULL REFERENCES projects(project_id) ON DELETE CASCADE,
      item_key         TEXT NOT NULL,
      type             TEXT NOT NULL CHECK (type IN ('bug', 'task', 'story', 'test_case', 'custom')),
      title            TEXT NOT NULL,
      description_doc_id TEXT NOT NULL REFERENCES documents(doc_id),
      status           TEXT NOT NULL,
      status_category  TEXT NOT NULL
                       CHECK (status_category IN ('backlog', 'todo', 'in_progress', 'in_review', 'done', 'canceled')),
      priority         TEXT NOT NULL DEFAULT 'p2' CHECK (priority IN ('p0', 'p1', 'p2', 'p3')),
      reporter_id      TEXT NOT NULL REFERENCES accounts(account_id),
      assignee_ids_json TEXT NOT NULL DEFAULT '[]',
      cycle_id         TEXT REFERENCES project_cycles(cycle_id) ON DELETE SET NULL,
      parent_item_id   TEXT REFERENCES work_items(item_id) ON DELETE SET NULL,
      tag_ids_json     TEXT NOT NULL DEFAULT '[]',
      custom_fields_json TEXT NOT NULL DEFAULT '{}',
      search_tokens    TEXT NOT NULL DEFAULT '',
      sort_rank        TEXT NOT NULL,
      due_at           TEXT,
      archived_at      TEXT,
      version          INTEGER NOT NULL DEFAULT 1,
      created_at       TEXT NOT NULL,
      updated_at       TEXT NOT NULL,
      UNIQUE (space_id, item_key)
    );
    CREATE INDEX IF NOT EXISTS idx_work_items_project_status ON work_items(project_id, status, sort_rank);
    CREATE INDEX IF NOT EXISTS work_items_body ON work_items(space_id, description_doc_id);

    -- The work items' full-text index, over the same search_tokens PostgreSQL
    -- indexes. It reads its content from the table itself.
    CREATE VIRTUAL TABLE IF NOT EXISTS work_items_fts USING fts5(
      search_tokens, content='work_items', content_rowid='rowid', tokenize='unicode61'
    );
    CREATE TRIGGER IF NOT EXISTS work_items_fts_after_insert AFTER INSERT ON work_items BEGIN
      INSERT INTO work_items_fts(rowid, search_tokens) VALUES (new.rowid, new.search_tokens);
    END;
    CREATE TRIGGER IF NOT EXISTS work_items_fts_after_update AFTER UPDATE OF search_tokens ON work_items BEGIN
      INSERT INTO work_items_fts(work_items_fts, rowid, search_tokens) VALUES ('delete', old.rowid, old.search_tokens);
      INSERT INTO work_items_fts(rowid, search_tokens) VALUES (new.rowid, new.search_tokens);
    END;
    CREATE TRIGGER IF NOT EXISTS work_items_fts_after_delete AFTER DELETE ON work_items BEGIN
      INSERT INTO work_items_fts(work_items_fts, rowid, search_tokens) VALUES ('delete', old.rowid, old.search_tokens);
    END;

    CREATE TABLE IF NOT EXISTS saved_views (
      view_id      TEXT PRIMARY KEY NOT NULL,
      space_id     TEXT NOT NULL REFERENCES space_platform_configs(space_id) ON DELETE CASCADE,
      project_id   TEXT REFERENCES projects(project_id) ON DELETE CASCADE,
      name         TEXT NOT NULL,
      layout       TEXT NOT NULL CHECK (layout IN ('list', 'kanban', 'table', 'timeline')),
      filter_json  TEXT NOT NULL DEFAULT '{}',
      group_by     TEXT,
      sort_json    TEXT NOT NULL DEFAULT '[]',
      visibility   TEXT NOT NULL DEFAULT 'space' CHECK (visibility IN ('private', 'space')),
      created_by   TEXT NOT NULL REFERENCES accounts(account_id),
      created_at   TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS saved_views_project ON saved_views(space_id, project_id);

    CREATE TABLE IF NOT EXISTS drive_nodes (
      node_id      TEXT PRIMARY KEY NOT NULL,
      space_id     TEXT NOT NULL REFERENCES space_platform_configs(space_id) ON DELETE CASCADE,
      parent_id    TEXT REFERENCES drive_nodes(node_id) ON DELETE CASCADE,
      kind         TEXT NOT NULL CHECK (kind IN ('folder', 'file')),
      name         TEXT NOT NULL,
      mime_type    TEXT,
      size_bytes   INTEGER NOT NULL DEFAULT 0,
      latest_sha256 TEXT,
      version      INTEGER NOT NULL DEFAULT 1,
      access_tags_json TEXT NOT NULL DEFAULT '[]',
      tag_match_mode TEXT NOT NULL DEFAULT 'any' CHECK (tag_match_mode IN ('any', 'all')),
      default_member_permission TEXT NOT NULL DEFAULT 'edit'
                    CHECK (default_member_permission IN ('view', 'comment', 'suggest', 'edit')),
      tag_permissions_json TEXT NOT NULL DEFAULT '{}',
      search_tokens TEXT NOT NULL DEFAULT '',
      created_by   TEXT NOT NULL REFERENCES accounts(account_id),
      updated_by   TEXT NOT NULL REFERENCES accounts(account_id),
      created_at   TEXT NOT NULL,
      updated_at   TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS drive_nodes_parent ON drive_nodes(space_id, parent_id, name);

    -- The drive's full-text index, over the names of its nodes.
    CREATE VIRTUAL TABLE IF NOT EXISTS drive_nodes_fts USING fts5(
      search_tokens, content='drive_nodes', content_rowid='rowid', tokenize='unicode61'
    );
    CREATE TRIGGER IF NOT EXISTS drive_nodes_fts_after_insert AFTER INSERT ON drive_nodes BEGIN
      INSERT INTO drive_nodes_fts(rowid, search_tokens) VALUES (new.rowid, new.search_tokens);
    END;
    CREATE TRIGGER IF NOT EXISTS drive_nodes_fts_after_update AFTER UPDATE OF search_tokens ON drive_nodes BEGIN
      INSERT INTO drive_nodes_fts(drive_nodes_fts, rowid, search_tokens) VALUES ('delete', old.rowid, old.search_tokens);
      INSERT INTO drive_nodes_fts(rowid, search_tokens) VALUES (new.rowid, new.search_tokens);
    END;
    CREATE TRIGGER IF NOT EXISTS drive_nodes_fts_after_delete AFTER DELETE ON drive_nodes BEGIN
      INSERT INTO drive_nodes_fts(drive_nodes_fts, rowid, search_tokens) VALUES ('delete', old.rowid, old.search_tokens);
    END;

    -- Every version a file has had, by the hash of its content. A version is never changed.
    CREATE TABLE IF NOT EXISTS drive_node_versions (
      node_id      TEXT NOT NULL REFERENCES drive_nodes(node_id) ON DELETE CASCADE,
      version      INTEGER NOT NULL,
      sha256       TEXT NOT NULL,
      size_bytes   INTEGER NOT NULL,
      mime_type    TEXT,
      uploaded_by  TEXT NOT NULL REFERENCES accounts(account_id),
      created_at   TEXT NOT NULL,
      PRIMARY KEY (node_id, version)
    );

    CREATE TABLE IF NOT EXISTS external_links (
      ext_link_id  TEXT PRIMARY KEY NOT NULL,
      space_id     TEXT NOT NULL REFERENCES space_platform_configs(space_id) ON DELETE CASCADE,
      object_uri   TEXT NOT NULL,
      provider     TEXT NOT NULL,
      kind         TEXT NOT NULL CHECK (kind IN ('pr', 'commit', 'branch', 'ci', 'url')),
      external_ref TEXT NOT NULL,
      title        TEXT NOT NULL,
      url          TEXT NOT NULL,
      status       TEXT NOT NULL DEFAULT 'open',
      meta_json    TEXT NOT NULL DEFAULT '{}',
      created_at   TEXT NOT NULL,
      updated_at   TEXT NOT NULL,
      UNIQUE (space_id, object_uri, provider, external_ref)
    );
    CREATE INDEX IF NOT EXISTS external_links_object ON external_links(space_id, object_uri, created_at);

    -- Where another system reports to a Space. The secret is sealed and never kept as given.
    CREATE TABLE IF NOT EXISTS webhook_endpoints (
      endpoint_id  TEXT PRIMARY KEY NOT NULL,
      space_id     TEXT NOT NULL REFERENCES space_platform_configs(space_id) ON DELETE CASCADE,
      provider     TEXT NOT NULL CHECK (provider IN ('github', 'gitlab', 'gitea', 'forgejo')),
      secret_sealed TEXT NOT NULL,
      created_by   TEXT NOT NULL REFERENCES accounts(account_id),
      created_at   TEXT NOT NULL,
      UNIQUE (space_id, provider)
    );

    -- Every report by the id its sender gave it. The same id coming again is
    -- the same report, and is not carried out a second time.
    CREATE TABLE IF NOT EXISTS webhook_deliveries (
      space_id     TEXT NOT NULL REFERENCES space_platform_configs(space_id) ON DELETE CASCADE,
      provider     TEXT NOT NULL CHECK (provider IN ('github', 'gitlab', 'gitea', 'forgejo')),
      delivery_id  TEXT NOT NULL,
      received_at  TEXT NOT NULL,
      result       TEXT NOT NULL,
      PRIMARY KEY (space_id, provider, delivery_id)
    );
    CREATE INDEX IF NOT EXISTS webhook_deliveries_received ON webhook_deliveries(received_at);
  `,
}
