import { describe, expect, it } from 'vitest'
import {
  ACCOUNT_ID_PATTERN,
  ULID_PATTERN,
  isUlid,
  newAccountId,
  newWorkItemId,
  ulid,
} from '../src/ids.js'

describe('identifiers', () => {
  it('makes ULIDs that sort by time and stay unique inside one millisecond', () => {
    const ids = new Set<string>()
    let previous = ''
    for (let step = 0; step < 5_000; step += 1) {
      // A thousand ids per millisecond, far more than one process makes.
      const id = ulid(1_700_000_000_000 + Math.floor(step / 1000))
      expect(id).toMatch(ULID_PATTERN)
      expect(isUlid(id)).toBe(true)
      expect(id > previous, `${id} after ${previous}`).toBe(true)
      previous = id
      ids.add(id)
    }
    expect(ids.size).toBe(5_000)
    expect(isUlid('not-a-ulid')).toBe(false)
    expect(isUlid('01JFK9')).toBe(false)
  })

  it('keeps counting up when the clock steps back', () => {
    ulid(1_700_000_000_000)
    const later = ulid(1_700_000_000_500)
    // The wall clock went back: the id still follows the one before it.
    const steppedBack = ulid(1_700_000_000_200)
    expect(steppedBack > later).toBe(true)
    const further = ulid(1_700_000_000_000)
    expect(further > steppedBack).toBe(true)
  })

  it('prefixes each kind of record with its own marker', () => {
    const account = newAccountId()
    expect(account).toMatch(ACCOUNT_ID_PATTERN)
    expect(newWorkItemId()).toMatch(/^wrk_[0-9A-HJKMNP-TV-Z]{26}$/)
    expect(newAccountId()).not.toBe(account)
  })
})
