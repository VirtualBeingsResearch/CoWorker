/**
 * Where an item stands in the order of a column of a board.
 *
 * A rank is a short text. Ranks are compared as bytes, which is what both
 * databases do — PostgreSQL by the column's `COLLATE "C"` and SQLite because
 * text is bytes to it — so a board reads in the same order on either.
 *
 * An item that is moved between two others takes a rank between theirs. The
 * digits are the 64 characters from `-` to `z` in the order of their bytes:
 * a digit is made half way between two that have room between them, and an
 * item that goes last has the last digit of the one before it stepped up by
 * one, so ranks stay short however often a column is rearranged.
 *
 * Between two ranks that are as close as two ranks can be there is no room.
 * `rankBetween` then answers `null`, and the column is numbered again from
 * scratch (`spreadRanks`), which is a cheap thing to do to a few hundred rows.
 *
 * This is fractional indexing, written here from its principles; it is not any
 * other project's code.
 */

/** The digits, in the order of their bytes. `-` is the lowest and `z` the highest. */
const DIGITS = '-0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ_abcdefghijklmnopqrstuvwxyz'
const TOP = DIGITS.length
/** Half way up the digits. */
const MIDDLE = Math.floor(TOP / 2) + 1
const LEVELS = new Map([...DIGITS].map((digit, at) => [digit, at + 1]))

/**
 * A rank as the numbers of its digits, each one more than its place in
 * `DIGITS`. Beyond the end of a rank the level is 0, which is below `-`:
 * a shorter rank comes first when it is the start of the longer one.
 */
type Levels = number[]

export const RANK_PATTERN = /^[0-9A-Z_a-z-]+$/

/** Whether `rank` is a rank as this module makes one. */
export function isRank(rank: unknown): rank is string {
  return typeof rank === 'string' && rank.length > 0 && rank.length <= 64 && RANK_PATTERN.test(rank)
}

const levels = (rank: string): Levels => {
  if (!isRank(rank)) throw new TypeError(`Not a rank: ${rank}`)
  return [...rank].map((digit) => LEVELS.get(digit)!)
}

const text = (made: Levels): string => made.map((level) => DIGITS[level - 1]).join('')

const levelAt = (rank: Levels, at: number): number => rank[at] ?? 0

/** Puts two ranks in the order a board reads them. */
export function compareRanks(left: string, right: string): number {
  return Buffer.compare(Buffer.from(left, 'utf8'), Buffer.from(right, 'utf8'))
}

/**
 * The lowest rank that comes after `rank` and stays short: its last digit one
 * up, or the digit before a run of top digits, or one digit more.
 */
function raised(rank: Levels): Levels {
  if (rank.length === 0) return [MIDDLE]
  const last = rank[rank.length - 1]!
  if (last < TOP) return [...rank.slice(0, -1), last + 1]
  let end = rank.length
  while (end > 0 && rank[end - 1] === TOP) end -= 1
  // Every digit is the top one: nothing is left to step up, so one is added.
  if (end === 0) return [...rank, MIDDLE]
  return [...rank.slice(0, end - 1), rank[end - 1]! + 1]
}

/**
 * The highest rank that comes before `rank` and stays short: its last digit
 * one down. `null` when there is nothing below it.
 */
function lowered(rank: Levels): Levels | null {
  const last = rank[rank.length - 1]!
  if (last > 1) return [...rank.slice(0, -1), last - 1]
  let start = rank.length
  while (start > 0 && rank[start - 1] === 1) start -= 1
  // Nothing but the lowest digit: nothing comes before it.
  if (start === 0) return null
  return [...rank.slice(0, start - 1), rank[start - 1]! - 1]
}

function betweenLevels(lower: Levels, upper: Levels): Levels | null {
  let at = 0
  while (levelAt(lower, at) === levelAt(upper, at)) at += 1
  const below = levelAt(lower, at)
  const above = levelAt(upper, at)
  // The lower rank is the start of the upper one. The new rank is the lower
  // one with the highest digit that still comes before the upper one, so that
  // the next one has a digit to step down to.
  if (below === 0) return above >= 2 ? [...lower, above - 1] : null
  // Otherwise the new rank keeps the lower digit and steps up what follows
  // it. It comes before the upper rank whatever follows that digit.
  return [...lower.slice(0, at + 1), ...raised(lower.slice(at + 1))]
}

/**
 * A rank that comes after `lower` and before `upper`, either of which may be
 * `null` for the start or the end of a column. `null` when there is no rank
 * between the two: the column is full there and has to be numbered again.
 *
 * @throws TypeError when both are given and `lower` does not come before `upper`.
 */
export function rankBetween(lower: string | null, upper: string | null): string | null {
  if (upper === null) {
    // At the end of a column there is nothing to keep clear of above, so the
    // rank is the lower one stepped up. An empty column starts in the middle.
    return lower === null ? text([MIDDLE]) : text(raised(levels(lower)))
  }
  if (lower === null) {
    // At the start of a column there is nothing to keep clear of below, so
    // the rank is the upper one stepped down.
    const stepped = lowered(levels(upper))
    return stepped === null ? null : text(stepped)
  }
  if (compareRanks(lower, upper) >= 0)
    throw new TypeError('A rank is made between two ranks that are in order')
  const made = betweenLevels(levels(lower), levels(upper))
  return made === null ? null : text(made)
}

/**
 * `count` ranks in order, each with the same room before and after it, for a
 * column that is numbered again. They are as short as the count allows and
 * leave room for many moves between any two neighbours.
 */
export function spreadRanks(count: number): string[] {
  if (!Number.isSafeInteger(count) || count < 0) throw new TypeError('Not a number of ranks')
  const width = count > 1024 ? 5 : count > 16 ? 3 : 2
  const room = TOP ** width
  const step = Math.floor(room / (count + 1))
  const digit = (value: number) => DIGITS[value]!
  return Array.from({ length: count }, (_, at) => {
    let value = step * (at + 1) + Math.floor(step / 2)
    const made: string[] = []
    for (let place = 0; place < width; place += 1) {
      made.unshift(digit(value % TOP))
      value = Math.floor(value / TOP)
    }
    return made.join('')
  })
}
