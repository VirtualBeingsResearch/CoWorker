import { AGENT_USER_ALIASES, AGENT_USER_ID } from '@coworker/contracts'

export { AGENT_USER_ALIASES, AGENT_USER_ID }

/** True when the id names Coworker's own memory owner under either historical name. */
export function isAgentUser(userId: unknown): boolean {
  return typeof userId === 'string' && (AGENT_USER_ALIASES as readonly string[]).includes(userId)
}

/** Maps every historical spelling of the owner onto the canonical one. */
export function canonicalUserId(userId: unknown): string {
  if (typeof userId !== 'string' || !userId) return AGENT_USER_ID
  return isAgentUser(userId) ? AGENT_USER_ID : userId
}

/**
 * Python wrote the owner's memories as user `agent`; early TypeScript builds
 * wrote `coworker`. Both refer to the same owner, so stores treat them as equal.
 * An empty side means "no filter" and matches anything.
 */
export function isSameMemoryUser(left: unknown, right: unknown): boolean {
  if (!left || !right) return true
  if (left === right) return true
  return isAgentUser(left) && isAgentUser(right)
}

/** Every stored `user_id` that denotes the same owner as `userId`. */
export function userIdsEquivalentTo(userId: string): string[] {
  return isAgentUser(userId) ? [...AGENT_USER_ALIASES] : [userId]
}
