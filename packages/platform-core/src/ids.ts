/**
 * Bytes nobody could have guessed, from the one source every runtime the
 * platform runs on has: a server, and the page of its interface — which
 * reads the editor's schema, and makes block ids with this.
 */
const randomBytes = (length: number): Uint8Array =>
  globalThis.crypto.getRandomValues(new Uint8Array(length))

/**
 * ULIDs sort by creation time as text on both stores, which all use a binary
 * collation for identifiers. Within one millisecond they keep arriving in
 * order, and a clock that steps back continues the earlier sequence instead of
 * risking a repeat.
 */
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
const TIME_LENGTH = 10
const RANDOM_LENGTH = 16
const RANDOM_BITS = 80n
export const ULID_PATTERN = /^[0-9A-HJKMNP-TV-Z]{26}$/

let lastTime = -1
let lastRandom = 0n

function encode(value: bigint, length: number): string {
  let out = ''
  for (let at = length - 1; at >= 0; at -= 1) {
    out = ALPHABET[Number(value & 31n)] + out
    value >>= 5n
  }
  return out
}

export function isUlid(value: unknown): value is string {
  return typeof value === 'string' && ULID_PATTERN.test(value)
}

export function ulid(now = Date.now()): string {
  const clock = Math.max(Math.floor(now), 0)
  if (clock <= lastTime) {
    // Same millisecond, or the clock stepped back: continue the sequence that
    // exists instead of risking a repeat or an id that sorts before its elder.
    lastRandom = (lastRandom + 1n) % (1n << RANDOM_BITS)
  } else {
    lastRandom = randomBytes(10).reduce((value, byte) => (value << 8n) | BigInt(byte), 0n)
    lastTime = clock
  }
  return encode(BigInt(lastTime), TIME_LENGTH) + encode(lastRandom, RANDOM_LENGTH)
}

export const ACCOUNT_ID_PATTERN = /^acc_[0-9A-HJKMNP-TV-Z]{26}$/

const id = (prefix: string) => `${prefix}_${ulid()}`

export const newAccountId = () => id('acc')
export const newIdentityId = () => id('idn')
export const newDeviceId = () => id('dev')
export const newGrantId = () => id('grt')
export const newCollectionId = () => id('col')
export const newDocumentId = () => id('doc')
export const newSuggestionId = () => id('sug')
export const newProjectId = () => id('prj')
export const newCycleId = () => id('cyc')
export const newWorkItemId = () => id('wrk')
export const newDriveNodeId = () => id('drv')
export const newThreadId = () => id('thr')
export const newCommentId = () => id('cmt')
export const newInboxId = () => id('inb')
export const newProposalId = () => id('prop')
export const newRunId = () => id('run')
export const newStepId = () => id('stp')
export const newLinkId = () => id('lnk')
export const newAuditId = () => id('aud')
export const newExtLinkId = () => id('ext')
export const newViewId = () => id('vw')
export const newEndpointId = () => id('whk')
export const newInviteId = () => id('inv')
