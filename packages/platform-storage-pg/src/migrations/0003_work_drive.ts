/**
 * The `work` and `drive` modules' tables: projects with their cycles and
 * work items, the views kept of them, the drive of a Space with the versions
 * of its files, the links from objects to other systems, and the endpoints by
 * which other systems report to a Space.
 *
 * This is the SQLite store's `0003_work_drive` on PostgreSQL. Three things
 * are PostgreSQL's own way of what that one does otherwise: `sort_rank` is
 * compared as bytes by an explicit `COLLATE "C"`, the full-text indexes of
 * work items and of drive nodes are `tsvector`s the tables generate from the
 * same `search_tokens`, and JSON is `jsonb`.
 */
import type { Migration } from '@coworker/platform-core'

export const workDrive: Migration = {
  id: '0003_work_drive',
  name: 'work_drive',
  sql: `
    CREATE TABLE IF NOT EXISTS projects (
      project_id   TEXT COLLATE "C" PRIMARY KEY,
      space_id     TEXT COLLATE "C" NOT NULL
                   REFERENCES space_platform_configs(space_id) ON DELETE CASCADE,
      project_key  TEXT COLLATE "C" NOT NULL,
      name         TEXT NOT NULL,
      description  TEXT NOT NULL DEFAULT '',
      access_tags_json JSONB NOT NULL DEFAULT '[]',
      tag_match_mode TEXT COLLATE "C" NOT NULL DEFAULT 'any'
                    CHECK (tag_match_mode IN ('any', 'all')),
      default_member_permission TEXT COLLATE "C" NOT NULL DEFAULT 'edit'
                    CHECK (default_member_permission IN ('view', 'comment', 'suggest', 'edit')),
      tag_permissions_json JSONB NOT NULL DEFAULT '{}',
      next_item_seq INTEGER NOT NULL DEFAULT 1,
      workflow_json JSONB NOT NULL,
      custom_schema_json JSONB NOT NULL DEFAULT '[]',
      created_by   TEXT COLLATE "C" NOT NULL REFERENCES accounts(account_id),
      created_at   TIMESTAMPTZ NOT NULL,
      updated_at   TIMESTAMPTZ NOT NULL,
      UNIQUE (space_id, project_key)
    );

    CREATE TABLE IF NOT EXISTS project_cycles (
      cycle_id     TEXT COLLATE "C" PRIMARY KEY,
      project_id   TEXT COLLATE "C" NOT NULL REFERENCES projects(project_id) ON DELETE CASCADE,
      name         TEXT NOT NULL,
      kind         TEXT COLLATE "C" NOT NULL DEFAULT 'cycle' CHECK (kind IN ('cycle', 'milestone')),
      status       TEXT COLLATE "C" NOT NULL DEFAULT 'active'
                   CHECK (status IN ('planned', 'active', 'completed')),
      starts_at    TIMESTAMPTZ,
      ends_at      TIMESTAMPTZ,
      created_at   TIMESTAMPTZ NOT NULL
    );
    CREATE INDEX IF NOT EXISTS project_cycles_project ON project_cycles(project_id, starts_at);

    -- A work item's text is in the document it names and nowhere else.
    -- sort_rank is compared as bytes, as SQLite compares text, so a board
    -- reads in the same order on either database.
    CREATE TABLE IF NOT EXISTS work_items (
      item_id          TEXT COLLATE "C" PRIMARY KEY,
      space_id         TEXT COLLATE "C" NOT NULL
                       REFERENCES space_platform_configs(space_id) ON DELETE CASCADE,
      project_id       TEXT COLLATE "C" NOT NULL REFERENCES projects(project_id) ON DELETE CASCADE,
      item_key         TEXT COLLATE "C" NOT NULL,
      type             TEXT COLLATE "C" NOT NULL
                       CHECK (type IN ('bug', 'task', 'story', 'test_case', 'custom')),
      title            TEXT NOT NULL,
      description_doc_id TEXT COLLATE "C" NOT NULL REFERENCES documents(doc_id),
      status           TEXT COLLATE "C" NOT NULL,
      status_category  TEXT COLLATE "C" NOT NULL
                       CHECK (status_category IN ('backlog', 'todo', 'in_progress', 'in_review', 'done', 'canceled')),
      priority         TEXT COLLATE "C" NOT NULL DEFAULT 'p2'
                       CHECK (priority IN ('p0', 'p1', 'p2', 'p3')),
      reporter_id      TEXT COLLATE "C" NOT NULL REFERENCES accounts(account_id),
      assignee_ids_json JSONB NOT NULL DEFAULT '[]',
      cycle_id         TEXT COLLATE "C" REFERENCES project_cycles(cycle_id) ON DELETE SET NULL,
      parent_item_id   TEXT COLLATE "C" REFERENCES work_items(item_id) ON DELETE SET NULL,
      tag_ids_json     JSONB NOT NULL DEFAULT '[]',
      custom_fields_json JSONB NOT NULL DEFAULT '{}',
      search_tokens    TEXT NOT NULL DEFAULT '',
      sort_rank        TEXT COLLATE "C" NOT NULL,
      due_at           TIMESTAMPTZ,
      archived_at      TIMESTAMPTZ,
      version          INTEGER NOT NULL DEFAULT 1,
      created_at       TIMESTAMPTZ NOT NULL,
      updated_at       TIMESTAMPTZ NOT NULL,
      UNIQUE (space_id, item_key),
      search_vector    tsvector GENERATED ALWAYS AS (to_tsvector('simple', search_tokens)) STORED
    );
    CREATE INDEX IF NOT EXISTS idx_work_items_project_status ON work_items(project_id, status, sort_rank);
    CREATE INDEX IF NOT EXISTS work_items_body ON work_items(space_id, description_doc_id);
    CREATE INDEX IF NOT EXISTS work_items_search ON work_items USING gin(search_vector);

    CREATE TABLE IF NOT EXISTS saved_views (
      view_id      TEXT COLLATE "C" PRIMARY KEY,
      space_id     TEXT COLLATE "C" NOT NULL
                   REFERENCES space_platform_configs(space_id) ON DELETE CASCADE,
      project_id   TEXT COLLATE "C" REFERENCES projects(project_id) ON DELETE CASCADE,
      name         TEXT NOT NULL,
      layout       TEXT COLLATE "C" NOT NULL CHECK (layout IN ('list', 'kanban', 'table', 'timeline')),
      filter_json  JSONB NOT NULL DEFAULT '{}',
      group_by     TEXT COLLATE "C",
      sort_json    JSONB NOT NULL DEFAULT '[]',
      visibility   TEXT COLLATE "C" NOT NULL DEFAULT 'space' CHECK (visibility IN ('private', 'space')),
      created_by   TEXT COLLATE "C" NOT NULL REFERENCES accounts(account_id),
      created_at   TIMESTAMPTZ NOT NULL
    );
    CREATE INDEX IF NOT EXISTS saved_views_project ON saved_views(space_id, project_id);

    CREATE TABLE IF NOT EXISTS drive_nodes (
      node_id      TEXT COLLATE "C" PRIMARY KEY,
      space_id     TEXT COLLATE "C" NOT NULL
                   REFERENCES space_platform_configs(space_id) ON DELETE CASCADE,
      parent_id    TEXT COLLATE "C" REFERENCES drive_nodes(node_id) ON DELETE CASCADE,
      kind         TEXT COLLATE "C" NOT NULL CHECK (kind IN ('folder', 'file')),
      name         TEXT NOT NULL,
      mime_type    TEXT COLLATE "C",
      size_bytes   INTEGER NOT NULL DEFAULT 0,
      latest_sha256 TEXT COLLATE "C",
      version      INTEGER NOT NULL DEFAULT 1,
      access_tags_json JSONB NOT NULL DEFAULT '[]',
      tag_match_mode TEXT COLLATE "C" NOT NULL DEFAULT 'any'
                    CHECK (tag_match_mode IN ('any', 'all')),
      default_member_permission TEXT COLLATE "C" NOT NULL DEFAULT 'edit'
                    CHECK (default_member_permission IN ('view', 'comment', 'suggest', 'edit')),
      tag_permissions_json JSONB NOT NULL DEFAULT '{}',
      search_tokens TEXT NOT NULL DEFAULT '',
      created_by   TEXT COLLATE "C" NOT NULL REFERENCES accounts(account_id),
      updated_by   TEXT COLLATE "C" NOT NULL REFERENCES accounts(account_id),
      created_at   TIMESTAMPTZ NOT NULL,
      updated_at   TIMESTAMPTZ NOT NULL,
      search_vector tsvector GENERATED ALWAYS AS (to_tsvector('simple', search_tokens)) STORED
    );
    CREATE INDEX IF NOT EXISTS drive_nodes_parent ON drive_nodes(space_id, parent_id, name);
    CREATE INDEX IF NOT EXISTS drive_nodes_search ON drive_nodes USING gin(search_vector);

    -- Every version a file has had, by the hash of its content. A version is never changed.
    CREATE TABLE IF NOT EXISTS drive_node_versions (
      node_id      TEXT COLLATE "C" NOT NULL REFERENCES drive_nodes(node_id) ON DELETE CASCADE,
      version      INTEGER NOT NULL,
      sha256       TEXT COLLATE "C" NOT NULL,
      size_bytes   INTEGER NOT NULL,
      mime_type    TEXT COLLATE "C",
      uploaded_by  TEXT COLLATE "C" NOT NULL REFERENCES accounts(account_id),
      created_at   TIMESTAMPTZ NOT NULL,
      PRIMARY KEY (node_id, version)
    );

    CREATE TABLE IF NOT EXISTS external_links (
      ext_link_id  TEXT COLLATE "C" PRIMARY KEY,
      space_id     TEXT COLLATE "C" NOT NULL
                   REFERENCES space_platform_configs(space_id) ON DELETE CASCADE,
      object_uri   TEXT COLLATE "C" NOT NULL,
      provider     TEXT COLLATE "C" NOT NULL,
      kind         TEXT COLLATE "C" NOT NULL CHECK (kind IN ('pr', 'commit', 'branch', 'ci', 'url')),
      external_ref TEXT COLLATE "C" NOT NULL,
      title        TEXT NOT NULL,
      url          TEXT NOT NULL,
      status       TEXT COLLATE "C" NOT NULL DEFAULT 'open',
      meta_json    JSONB NOT NULL DEFAULT '{}',
      created_at   TIMESTAMPTZ NOT NULL,
      updated_at   TIMESTAMPTZ NOT NULL,
      UNIQUE (space_id, object_uri, provider, external_ref)
    );
    CREATE INDEX IF NOT EXISTS external_links_object ON external_links(space_id, object_uri, created_at);

    -- Where another system reports to a Space. The secret is sealed and never kept as given.
    CREATE TABLE IF NOT EXISTS webhook_endpoints (
      endpoint_id  TEXT COLLATE "C" PRIMARY KEY,
      space_id     TEXT COLLATE "C" NOT NULL
                   REFERENCES space_platform_configs(space_id) ON DELETE CASCADE,
      provider     TEXT COLLATE "C" NOT NULL CHECK (provider IN ('github', 'gitlab', 'gitea', 'forgejo')),
      secret_sealed TEXT NOT NULL,
      created_by   TEXT COLLATE "C" NOT NULL REFERENCES accounts(account_id),
      created_at   TIMESTAMPTZ NOT NULL,
      UNIQUE (space_id, provider)
    );

    -- Every report by the id its sender gave it. The same id coming again is
    -- the same report, and is not carried out a second time.
    CREATE TABLE IF NOT EXISTS webhook_deliveries (
      space_id     TEXT COLLATE "C" NOT NULL
                   REFERENCES space_platform_configs(space_id) ON DELETE CASCADE,
      provider     TEXT COLLATE "C" NOT NULL
                   CHECK (provider IN ('github', 'gitlab', 'gitea', 'forgejo')),
      delivery_id  TEXT COLLATE "C" NOT NULL,
      received_at  TIMESTAMPTZ NOT NULL,
      result       TEXT NOT NULL,
      PRIMARY KEY (space_id, provider, delivery_id)
    );
    CREATE INDEX IF NOT EXISTS webhook_deliveries_received ON webhook_deliveries(received_at);
  `,
}
