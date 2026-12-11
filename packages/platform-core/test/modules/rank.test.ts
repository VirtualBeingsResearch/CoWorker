/**
 * Where an item stands in a column: a rank between two others, short however
 * often the column is rearranged, and in the same order on both databases.
 */
import { describe, expect, it } from 'vitest'
import { compareRanks, isRank, placement, rankBetween, spreadRanks } from '../../src/work/index.js'

/** Numbers between 0 and 1 from a fixed seed, so that the same ranks are made every time. */
const seeded = (seed: number) => () => {
  seed = (seed * 1103515245 + 12345) % 2147483648
  return seed / 2147483648
}

const DIGITS = '-0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ_abcdefghijklmnopqrstuvwxyz'
const anyRank = (next: () => number, longest = 6) =>
  Array.from(
    { length: 1 + Math.floor(next() * longest) },
    () => DIGITS[Math.floor(next() * 64)],
  ).join('')

/** Puts two ranks in order, and drops the pairs that are the same. */
const ordered = (next: () => number, count: number, longest?: number) => {
  const pairs: Array<[string, string]> = []
  while (pairs.length < count) {
    const a = anyRank(next, longest)
    const b = anyRank(next, longest)
    if (a === b) continue
    pairs.push(compareRanks(a, b) < 0 ? [a, b] : [b, a])
  }
  return pairs
}

/** A rank longer than this is not made: the column is numbered again instead. */
const RANK_MAX = 9

describe('a rank', () => {
  it('is told from what is not one', () => {
    for (const rank of ['-', '0', 'V', 'a-', 'zz', 'a'.repeat(64)]) expect(isRank(rank)).toBe(true)
    for (const rank of ['', 'a b', 'a.b', 'a/b', 'é', 'a'.repeat(65), 7, null, undefined])
      expect(isRank(rank), String(rank)).toBe(false)
  })

  it('is compared as its bytes read, which is how both databases compare it', () => {
    const next = seeded(41)
    for (const [a, b] of ordered(next, 3000)) {
      // Every character of a rank is ASCII, so text compared one character at a time is bytes compared.
      expect(Math.sign(compareRanks(a, b))).toBe(-1)
      expect(Math.sign(compareRanks(b, a))).toBe(1)
      expect(compareRanks(a, a)).toBe(0)
      // A shorter rank comes first when it is the start of the longer one.
      if (b.startsWith(a)) expect(a < b).toBe(true)
    }
  })
})

describe('a rank between two others', () => {
  it('comes after the one and before the other, or there is none', () => {
    const next = seeded(7)
    for (const [lower, upper] of ordered(next, 5000)) {
      const made = rankBetween(lower, upper)
      if (made === null) continue
      expect(isRank(made)).toBe(true)
      expect(compareRanks(lower, made) < 0, `${lower} < ${made} < ${upper}`).toBe(true)
      expect(compareRanks(made, upper) < 0, `${lower} < ${made} < ${upper}`).toBe(true)
    }
  })

  it('is refused when the two are not in order', () => {
    expect(() => rankBetween('b', 'a')).toThrow(TypeError)
    expect(() => rankBetween('a', 'a')).toThrow(TypeError)
  })

  it('is found between every two neighbours of a pair of short ranks, unless they are as close as two can be', () => {
    // Every one-digit rank, and the two-digit ranks that start with one of the lowest sixteen, against each other.
    const singles = [...DIGITS]
    const doubles = singles
      .slice(0, 16)
      .flatMap((first) => singles.map((second) => `${first}${second}`))
    const short = [...singles, ...doubles]
    let made = 0
    const full: Array<[string, string]> = []
    for (const lower of short)
      for (const upper of short) {
        if (compareRanks(lower, upper) >= 0) continue
        const between = rankBetween(lower, upper)
        if (between === null) full.push([lower, upper])
        else {
          made += 1
          expect(compareRanks(lower, between) < 0 && compareRanks(between, upper) < 0).toBe(true)
        }
      }
    // What is full is exactly each digit followed by the lowest one after it: `a` and `a-` have nothing
    // between them, where `a` and `a0` have `a-`.
    expect(full).toEqual(singles.slice(0, 16).map((digit) => [digit, `${digit}-`]))
    expect(rankBetween('a', 'a-')).toBeNull()
    expect(rankBetween('a', 'a0')).toBe('a-')
    expect(rankBetween('-', '--')).toBeNull()
    expect(made).toBeGreaterThan(500_000)
  })

  it('at the start comes before the first, and at the end after the last', () => {
    const next = seeded(99)
    for (let turn = 0; turn < 3000; turn++) {
      const rank = anyRank(next)
      const first = rankBetween(null, rank)
      // Nothing comes before a rank made of the lowest digit alone.
      if (rank.split('').every((digit) => digit === '-')) expect(first).toBeNull()
      else {
        expect(compareRanks(first!, rank) < 0).toBe(true)
      }
      expect(compareRanks(rankBetween(rank, null)!, rank) > 0).toBe(true)
    }
    // An empty column starts in the middle of the digits.
    expect(rankBetween(null, null)).toBe('V')
  })
})

describe('a column that keeps growing', () => {
  it('has ranks that stay short, however many are added at its end', () => {
    // As a board does it: a rank past the limit is not made, and the column is numbered again from the middle.
    let last = rankBetween(null, null)!
    let longest = last.length
    let again = 0
    for (let added = 0; added < 10_000; added++) {
      const made = rankBetween(last, null)!
      if (made.length > RANK_MAX) {
        again += 1
        last = rankBetween(null, null)!
      } else {
        last = made
        longest = Math.max(longest, last.length)
      }
    }
    expect(longest).toBeLessThanOrEqual(RANK_MAX)
    // One more digit is added about once every thirty ranks, so the column is numbered again about once in two hundred and seventy.
    expect(again).toBeGreaterThan(20)
    expect(again).toBeLessThan(60)
  })

  it('has room before its first rank until the lowest digit is reached, and then is numbered again', () => {
    // A column starts in the middle of the digits, so the first item can be pushed down as often as that leaves room.
    let first = rankBetween(null, null)!
    let full = 0
    let steps = 0
    for (let added = 0; added < 2000; added++) {
      const made = rankBetween(null, first)
      if (made === null) full += 1
      else {
        first = made
        steps += 1
      }
    }
    expect(first).toBe('-')
    expect(steps).toBe(32)
    // From there nothing comes before it, and the column is numbered again.
    expect(full).toBe(2000 - steps)
    // Numbered again, there is room before the first once more.
    const ranks = spreadRanks(40)
    expect(compareRanks(rankBetween(null, ranks[0]!)!, ranks[0]!) < 0).toBe(true)
  })
})

describe('a column that is numbered again', () => {
  it('gets ranks in order, with room between every two neighbours', () => {
    expect(spreadRanks(0)).toEqual([])
    for (const count of [1, 2, 17, 300, 1025, 2000]) {
      const ranks = spreadRanks(count)
      expect(ranks).toHaveLength(count)
      expect(new Set(ranks).size).toBe(count)
      for (const rank of ranks) expect(isRank(rank)).toBe(true)
      for (let at = 1; at < ranks.length; at++) {
        expect(compareRanks(ranks[at - 1]!, ranks[at]!) < 0).toBe(true)
        expect(
          rankBetween(ranks[at - 1]!, ranks[at]!),
          `${ranks[at - 1]} and ${ranks[at]}`,
        ).not.toBeNull()
      }
      // As short as the count allows.
      expect(ranks[0]!.length).toBe(count > 1024 ? 5 : count > 16 ? 3 : 2)
    }
    expect(() => spreadRanks(-1)).toThrow(TypeError)
    expect(() => spreadRanks(1.5)).toThrow(TypeError)
  })
})

describe('where a moved item goes', () => {
  it('takes a rank between its new neighbours, and numbers the column again only where it is full', () => {
    const column = ['U', 'V', 'W']
    expect(placement(column, 3)).toEqual({ rank: 'X', ranks: null })
    // Before the first, and between two that have room.
    expect(placement(column, 0)).toEqual({ rank: 'T', ranks: null })
    const between = placement(column, 1)
    expect(between.ranks).toBeNull()
    expect(compareRanks('U', between.rank) < 0 && compareRanks(between.rank, 'V') < 0).toBe(true)
    // Between two that are as close as two can be: every rank is made anew, and the item takes its place among them.
    const full = placement(['a', 'a-'], 1)
    expect(full.ranks).toEqual(spreadRanks(3))
    expect(full.rank).toBe(full.ranks![1])
    expect(() => placement(column, 4)).toThrow()
  })
})
