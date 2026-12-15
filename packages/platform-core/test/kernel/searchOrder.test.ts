/**
 * What a search keeps when a table has more matches than it is asked for: the
 * newest — on SQLite, and on PostgreSQL when one is named.
 *
 * Which rows a database hands over when it is asked for a few of many, in no
 * order named, is its own affair, and is not the same from one to the next.
 * The order is therefore written into every question the index asks.
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { openPostgresStore } from '../../../platform-storage-pg/src/index.js'
import { openSqliteStore } from '../../../platform-storage-sqlite/src/index.js'
import { DOCUMENT_SEARCH } from '../../src/storage/documents.js'
import type { PlatformStore } from '../../src/storage/index.js'
import { SearchIndex } from '../../src/storage/search.js'
import { searchTokens, tokenize } from '../../src/tokenizer.js'
import { NICK, SPACE } from './harness.js'

const DATABASE = process.env['PLATFORM_TEST_DATABASE_URL']
// Continuous integration sets this: a suite that was skipped has verified nothing.
if (process.env['PLATFORM_TEST_REQUIRED'] === '1' && !DATABASE)
  throw new Error(
    'The PostgreSQL half of the search suite is required, and no database was named. Start "docker compose -f docker-compose.storage-test.yaml up -d", or set PLATFORM_TEST_DATABASE_URL.',
  )

/** More matches than are asked for, so that some are left out by the limit. */
const TOTAL = 30
const ASKED = 5

/**
 * What a test opened, and how it is dropped — last opened, first dropped: a
 * store before the directory it is in.
 */
const opened: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const drop of opened.splice(0).reverse()) await drop()
})

const directory = async (): Promise<string> => {
  const dir = await mkdtemp(path.join(tmpdir(), 'platform-search-'))
  opened.push(() => rm(dir, { recursive: true, force: true }))
  return dir
}

const onSqlite = async (): Promise<PlatformStore> => {
  const dir = await directory()
  const store = await openSqliteStore({
    path: path.join(dir, 'platform.db'),
    blobDir: path.join(dir, 'blobs'),
  })
  opened.push(() => store.close())
  return store
}

const onPostgres = async (): Promise<PlatformStore> => {
  const dir = await directory()
  // A schema of this test's own, so that what an earlier run left is never read as this one's.
  const schema = `platform_search_${process.pid.toString(36)}`
  const store = await openPostgresStore({
    connectionString: DATABASE,
    schema,
    blobs: { kind: 'local', dir: path.join(dir, 'blobs') },
  })
  // Dropped while the store's connections are still the schema's own.
  opened.push(() => store.db.run(`DROP SCHEMA ${schema} CASCADE`).then(() => store.close()))
  return store
}

/**
 * Writes the documents, the oldest first: the order a table keeps its rows in
 * when nothing says otherwise. Their titles say which is which.
 */
async function write(store: PlatformStore): Promise<string[]> {
  const at = Date.parse('2026-12-12T09:00:00.000Z')
  const titles: string[] = []
  for (let number = 0; number < TOTAL; number += 1) {
    const title = `needle note ${String(number).padStart(2, '0')}`
    titles.push(title)
    const when = new Date(at + number * 60_000).toISOString()
    await store.repos.docs.putDocument({
      doc_id: `doc_01HZX0${String(number).padStart(3, '0')}${'0'.repeat(17)}`,
      space_id: SPACE,
      collection_id: null,
      parent_doc_id: null,
      kind: 'page',
      title,
      version: 0,
      schema_version: 1,
      plain_text_cache: title,
      search_tokens: searchTokens(title),
      sort_order: number,
      created_by: NICK.account_id,
      updated_by: NICK.account_id,
      archived_at: null,
      created_at: when,
      updated_at: when,
    })
  }
  return titles
}

/** Asks for fewer than there are, and is answered the newest, the newest first. */
async function keepsTheNewest(store: Promise<PlatformStore>): Promise<void> {
  const opened = await store
  const at = '2026-12-12T09:00:00.000Z'
  // What a document hangs by, as both databases insist: who wrote it, and the platform's record of its Space.
  await opened.repos.accounts.putAccount(NICK)
  await opened.repos.spaceConfigs.put({
    space_id: SPACE,
    slug: null,
    host_domain: 'team-a.com',
    enabled_modules_json: '["im","doc","work","drive"]',
    max_agent_hop_depth: 6,
    migrated_to_json: null,
    created_at: at,
    updated_at: at,
  })
  const titles = await write(opened)
  const hits = await new SearchIndex(opened.db).add(DOCUMENT_SEARCH).search({
    space_id: SPACE,
    tokens: tokenize('needle'),
    limit: ASKED,
  })
  expect(hits.map((hit) => hit.title)).toEqual(titles.slice(-ASKED).reverse())
}

describe('what a search keeps when a table has more matches than asked for', () => {
  it('is the newest, on SQLite', async () => keepsTheNewest(onSqlite()))
  describe.skipIf(!DATABASE)('on PostgreSQL', () => {
    it('is the newest', async () => keepsTheNewest(onPostgres()))
  })
})
