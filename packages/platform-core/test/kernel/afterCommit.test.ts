/**
 * What follows a commit runs after it, and only after it. These are the
 * guarantees every service is built on, and the second half of
 * Persist-Before-Broadcast: the first half is a transaction.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { SqliteDatabase } from '../../../platform-storage-sqlite/src/database.js'
import { MIGRATIONS } from '../../../platform-storage-sqlite/src/migrations/index.js'
import { AfterCommit } from '../../src/kernel/index.js'
import type { BlobBytes } from '../../src/storage/index.js'
import { applyMigrations, repositoriesOf } from '../../src/storage/index.js'

const config = (spaceId: string) => ({
  space_id: spaceId,
  slug: null,
  host_domain: 'team-a.com',
  enabled_modules_json: '["im"]',
  max_agent_hop_depth: 6,
  migrated_to_json: null,
  created_at: '2026-12-12T09:00:00.000Z',
  updated_at: '2026-12-12T09:00:00.000Z',
})

/** Bytes are never asked for here; the repositories only need something to hold. */
const noBlobs: BlobBytes = {
  write: async () => undefined,
  read: async () => undefined,
  remove: async () => false,
}

describe('what follows a commit', () => {
  let db: SqliteDatabase
  let after: AfterCommit
  const log: string[] = []

  beforeEach(async () => {
    log.length = 0
    db = new SqliteDatabase(':memory:')
    await applyMigrations(db, MIGRATIONS)
    after = new AfterCommit(db, {
      onEffectError: (error) => void log.push(`failed:${(error as Error).message}`),
    })
  })
  afterEach(async () => {
    await db.close()
  })

  it('runs what was scheduled only once the transaction has committed', async () => {
    const { spaceConfigs } = repositoriesOf(db, noBlobs)
    const result = await after.run(async (schedule) => {
      await spaceConfigs.put(config('kept'))
      expect(db.inTransaction).toBe(true)
      schedule(() => {
        log.push(`told:${db.inTransaction}`)
      })
      return 'done'
    })
    expect(result).toBe('done')
    expect(log).toEqual(['told:false'])
    expect(await spaceConfigs.get('kept')).toEqual(config('kept'))
  })

  it('runs nothing of what a rolled back transaction scheduled', async () => {
    const { spaceConfigs } = repositoriesOf(db, noBlobs)
    await expect(
      after.run(async (schedule) => {
        await spaceConfigs.put(config('dropped'))
        schedule(() => void log.push('told'))
        throw new Error('nothing of this stays')
      }),
    ).rejects.toThrow('nothing of this stays')
    expect(log).toEqual([])
    expect(await spaceConfigs.get('dropped')).toBeUndefined()
  })

  it('lets a write made inside an open transaction wait for the commit of the one around it', async () => {
    const { spaceConfigs } = repositoriesOf(db, noBlobs)
    await after.run(async (outer) => {
      outer(() => void log.push('outer'))
      await after.run(async (inner) => {
        await spaceConfigs.put(config('inner'))
        inner(() => void log.push('inner'))
      })
      // Ending the inner transaction committed nothing: the outer one is still open.
      expect(db.inTransaction).toBe(true)
      expect(log).toEqual([])
    })
    expect(log).toEqual(['outer', 'inner'])
    expect(await spaceConfigs.get('inner')).toEqual(config('inner'))
  })

  it('runs nothing of what a write inside a rolled back transaction scheduled', async () => {
    const { spaceConfigs } = repositoriesOf(db, noBlobs)
    await expect(
      after.run(async (outer) => {
        await after.run(async (inner) => {
          await spaceConfigs.put(config('gone'))
          inner(() => void log.push('inner'))
        })
        outer(() => void log.push('outer'))
        throw new Error('rolled back')
      }),
    ).rejects.toThrow('rolled back')
    expect(log).toEqual([])
    expect(await spaceConfigs.get('gone')).toBeUndefined()
  })

  it('refuses to schedule inside a transaction opened on the database directly', async () => {
    // There is no place to keep what should follow such a transaction, so
    // letting it be scheduled would have it run before the commit.
    await db.transaction(async () => {
      await expect(after.run(async () => 1)).rejects.toThrow('through AfterCommit.run')
    })
  })

  it('goes on telling the rest when one scheduled effect fails, and says what it failed with', async () => {
    await after.run(async (schedule) => {
      schedule(() => {
        throw new Error('the connection is gone')
      })
      schedule(() => void log.push('second'))
      schedule(() => Promise.reject(new Error('the push channel is gone')))
      schedule(() => void log.push('fourth'))
    })
    expect(log).toEqual([
      'failed:the connection is gone',
      'second',
      'failed:the push channel is gone',
      'fourth',
    ])
  })

  it('schedules nothing when the work scheduled nothing, and still commits', async () => {
    const { spaceConfigs } = repositoriesOf(db, noBlobs)
    expect(
      await after.run(async () => {
        await spaceConfigs.put(config('quiet'))
        return 7
      }),
    ).toBe(7)
    expect(await spaceConfigs.get('quiet')).toEqual(config('quiet'))
    expect(log).toEqual([])
  })
})
