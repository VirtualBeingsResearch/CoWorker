import { describe, expect, it } from 'vitest'
import { SqliteDatabase } from '../../platform-storage-sqlite/src/database.js'
import { cell, platformTables, searchParam } from '../src/storage/index.js'
import {
  applyMigrations,
  checkMigrations,
  type AppliedMigration,
  type Migration,
} from '../src/storage/migrations.js'
import { Table, table } from '../src/storage/table.js'

const script = (id: string, sql = 'SELECT 1;'): Migration => ({ id, name: id.slice(5), sql })

describe('what a store may bring as migrations', () => {
  it('accepts a list numbered from 0001 and rising, each id carrying its name', () => {
    expect(() =>
      checkMigrations([
        script('0001_identity'),
        script('0002_kernel', 'CREATE TABLE kernel (id TEXT)'),
      ]),
    ).not.toThrow()
  })

  it('refuses a list that is empty, misnamed, out of order or empty in a script', () => {
    expect(() => checkMigrations([])).toThrow('at least one')
    expect(() => checkMigrations([script('0001_identity'), script('0001_again')])).toThrow(
      'strictly increase',
    )
    expect(() => checkMigrations([script('0002_first')])).not.toThrow()
    expect(() => checkMigrations([{ ...script('0001_identity'), name: 'other' }])).toThrow(
      'with its name',
    )
    expect(() => checkMigrations([script('1_short')])).toThrow('with its name')
    expect(() => checkMigrations([script('0000_zero')])).toThrow('strictly increase')
    expect(() => checkMigrations([script('0001_identity', '   ')])).toThrow('is empty')
  })
})

describe('applying migrations', () => {
  const at = new Date('2026-12-12T09:00:00.000Z')
  const first: Migration = {
    id: '0001_first',
    name: 'first',
    sql: 'CREATE TABLE one (id TEXT NOT NULL)',
  }
  const second: Migration = {
    id: '0002_second',
    name: 'second',
    sql: "INSERT INTO one (id) VALUES ('a')",
  }

  it('applies each once, and nothing on the next opening', async () => {
    const db = new SqliteDatabase(':memory:')
    try {
      expect(await applyMigrations(db, [first], () => at)).toEqual<AppliedMigration[]>([
        { id: '0001_first', name: 'first', applied_at: at.toISOString() },
      ])
      expect(await applyMigrations(db, [first], () => at)).toEqual([])
      expect(await applyMigrations(db, [first, second], () => at)).toEqual([
        { id: '0002_second', name: 'second', applied_at: at.toISOString() },
      ])
      expect(await db.all('SELECT id FROM one')).toEqual([{ id: 'a' }])
      expect(await db.all('SELECT id FROM platform_migrations ORDER BY id')).toEqual([
        { id: '0001_first' },
        { id: '0002_second' },
      ])
    } finally {
      await db.close()
    }
  })

  it('refuses to go on when the database remembers a migration the store does not bring', async () => {
    const db = new SqliteDatabase(':memory:')
    try {
      await applyMigrations(db, [first])
      await expect(applyMigrations(db, [second])).rejects.toThrow('recorded in this database')
    } finally {
      await db.close()
    }
  })

  it('leaves nothing of a migration that fails halfway, not even its record', async () => {
    const db = new SqliteDatabase(':memory:')
    const broken: Migration = {
      id: '0001_broken',
      name: 'broken',
      sql: `CREATE TABLE half (id TEXT NOT NULL); INSERT INTO half (id) VALUES (NULL);`,
    }
    try {
      await expect(applyMigrations(db, [broken])).rejects.toThrow()
      expect(
        await db.all(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'half'`),
      ).toEqual([])
      expect(await db.all('SELECT id FROM platform_migrations')).toEqual([])
      // The database is as it was, and the next migration is a normal one.
      await applyMigrations(db, [first])
      expect(await db.all('SELECT id FROM platform_migrations')).toEqual([{ id: '0001_first' }])
    } finally {
      await db.close()
    }
  })
})

describe('a table of the schema', () => {
  const PEOPLE = table(
    'people',
    [
      { name: 'id', type: 'text' },
      { name: 'name', type: 'text' },
      { name: 'age', type: 'integer' },
      { name: 'ok', type: 'boolean' },
      { name: 'profile', type: 'json' },
      { name: 'seen_at', type: 'time' },
    ],
    ['id'],
  )

  it('writes its statements with a `?` for every value, in the order given', () => {
    expect(
      PEOPLE.upsert({ id: 'a', name: 'Ada', age: 36, ok: 1, profile: '{}', seen_at: 't' }),
    ).toEqual({
      sql: 'INSERT INTO people ("id", "name", "age", "ok", "profile", "seen_at") VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT ("id") DO UPDATE SET "name" = excluded."name", "age" = excluded."age", "ok" = excluded."ok", "profile" = excluded."profile", "seen_at" = excluded."seen_at"',
      params: ['a', 'Ada', 36, 1, '{}', 't'],
    })
    expect(
      PEOPLE.insertOrIgnore({ id: 'a', name: null, age: 0, ok: 0, profile: null, seen_at: null }),
    ).toEqual({
      sql: 'INSERT INTO people ("id", "name", "age", "ok", "profile", "seen_at") VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT ("id") DO NOTHING',
      params: ['a', null, 0, 0, null, null],
    })
  })

  it('selects by equality, by a set, in an order and a page', () => {
    expect(PEOPLE.select({ ok: 1 })).toEqual({
      sql: 'SELECT "id", "name", "age", "ok", "profile", "seen_at" FROM people WHERE "ok" = ?',
      params: [1],
    })
    expect(
      PEOPLE.select({ id: ['a', 'b'] }, { order: '"age" DESC', limit: 10, offset: 20 }),
    ).toEqual({
      sql: 'SELECT "id", "name", "age", "ok", "profile", "seen_at" FROM people WHERE "id" IN (?, ?) ORDER BY "age" DESC LIMIT ? OFFSET ?',
      params: ['a', 'b', 10, 20],
    })
    // A set with nothing in it matches nothing, where `IN ()` would be a syntax error.
    expect(PEOPLE.select({ id: [] }).sql).toMatch(/WHERE 0 = 1$/)
    expect(PEOPLE.select().sql).toBe(
      'SELECT "id", "name", "age", "ok", "profile", "seen_at" FROM people',
    )
    expect(PEOPLE.deleteByKey({ id: 'a' })).toEqual({
      sql: 'DELETE FROM people WHERE "id" = ?',
      params: ['a'],
    })
  })

  it('asks for an empty column with `IS NULL`, because nothing equals null', () => {
    // `= NULL` is never true on either database, which would make such a filter
    // match no row at all and say nothing about it.
    expect(PEOPLE.select({ name: null })).toEqual({
      sql: 'SELECT "id", "name", "age", "ok", "profile", "seen_at" FROM people WHERE "name" IS NULL',
      params: [],
    })
    expect(PEOPLE.update({ name: 'Ada' }, { id: 'a', seen_at: null })).toEqual({
      sql: 'UPDATE people SET "name" = ? WHERE "id" = ? AND "seen_at" IS NULL',
      params: ['Ada', 'a'],
    })
  })

  it('refuses a name that is not one of its columns', () => {
    expect(() => PEOPLE.select({ 'id; DROP TABLE people': 1 })).toThrow('Not a column name')
    expect(
      () => new Table('people; DROP TABLE people', [{ name: 'id', type: 'text' }], ['id']),
    ).toThrow('Not a column name')
    expect(() => table('keyless', [{ name: 'id', type: 'text' }], [])).toThrow('has no key')
    expect(() => table('unkeyed', [{ name: 'id', type: 'text' }], ['other'])).toThrow(
      'is not a column',
    )
    expect(() => PEOPLE.upsert({ id: 'a' })).toThrow('a row has no name')
  })

  it('is among the tables the conformance suite reads the databases against', () => {
    expect(platformTables().map(({ name }) => name)).toEqual(
      expect.arrayContaining(['accounts', 'people', 'object_grants', 'blobs']),
    )
  })
})

describe('reading what a driver hands back', () => {
  it('reads a flag, a number, a time and a document the same from either database', () => {
    expect(cell.bool(true)).toBe(true)
    expect(cell.bool(1)).toBe(true)
    expect(cell.bool('t')).toBe(true)
    expect(cell.bool(false)).toBe(false)
    expect(cell.bool(0)).toBe(false)
    expect(cell.bool(null)).toBe(false)
    expect(cell.int('42')).toBe(42)
    expect(cell.int(7)).toBe(7)
    expect(cell.time(new Date('2026-12-12T09:00:00.000Z'))).toBe('2026-12-12T09:00:00.000Z')
    expect(cell.time('2026-12-12T09:00:00.000Z')).toBe('2026-12-12T09:00:00.000Z')
    expect(cell.time(null)).toBeNull()
    expect(cell.json('{"a":[1]}')).toEqual({ a: [1] })
    expect(cell.json({ a: [1] })).toEqual({ a: [1] })
    expect(cell.text(null)).toBeNull()
    expect(cell.text(undefined)).toBeNull()
    expect(cell.text(5)).toBe('5')
  })

  it('reads bytes back as plain bytes, from either driver and as the same bytes', () => {
    const written = new Uint8Array([0, 255, 1, 2])
    // What SQLite reads back is passed on as it is, and what PostgreSQL reads
    // back, a Buffer, is the same plain bytes afterwards.
    const read = cell.binary(Buffer.from(written))
    expect(read?.constructor).toBe(Uint8Array)
    expect(read).toEqual(written)
    expect(cell.binary(written)).toBe(written)
    expect(cell.binary([3, 4])).toEqual(new Uint8Array([3, 4]))
    expect(cell.binary(null)).toBeNull()
    expect(cell.binary(undefined)).toBeNull()
  })
})

describe('asking for a full-text match', () => {
  it('asks each database in its own grammar for every token', () => {
    expect(searchParam('postgres', ['core', '108', 'core108'])).toBe('core & 108 & core108')
    expect(searchParam('sqlite', ['核心', '研', '文档'])).toBe('"核心" "研" "文档"')
  })

  it('stars the last token when asked, so a word being typed finds its completions', () => {
    expect(searchParam('postgres', ['cor', '文档'], { prefixLast: true })).toBe('cor & 文档:*')
    expect(searchParam('sqlite', ['cor', '文档'], { prefixLast: true })).toBe('"cor" "文档"*')
  })

  it('gives nothing to search for when the words gave nothing to look up', () => {
    expect(searchParam('sqlite', [])).toBeNull()
    expect(searchParam('postgres', ['', '  ', '!!!'])).toBeNull()
  })

  it('keeps the grammar of a query out of what a client typed', () => {
    // Quotes and operators in a word are dropped: a token is letters and digits.
    expect(searchParam('sqlite', ['a" OR 1=1 --'])).toBe('"aOR11"')
    expect(searchParam('postgres', ['a & b', '(x)'])).toBe('ab & x')
  })
})
