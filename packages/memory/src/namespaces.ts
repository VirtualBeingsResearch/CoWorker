import { AGENT_USER_ID } from '@coworker/contracts'

/**
 * Owner namespace of the main line's long-term memory. It is the historical
 * agent user id, so every memory written before namespaces existed stays in
 * the main line's scope unchanged.
 */
export const MAIN_MEMORY_OWNER = AGENT_USER_ID

/** Long-term memories every partner may read and write on purpose. */
export const SHARED_MEMORY_OWNER = 'shared'

/** Prefix that turns a sprite id into its own memory owner namespace. */
export const SPRITE_MEMORY_OWNER_PREFIX = 'sprite:'

/** ID shape shared by sprite directories, memory owners, and manifests. */
export const SPRITE_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,47}$/

/**
 * Namespace of one sprite's long-term memory (`sprite:<id>`). The suffix is a
 * validated sprite id, so an owner can never address a path outside the sprite
 * hierarchy.
 */
export function spriteMemoryOwner(spriteId: string): string {
  const id = spriteId.trim()
  if (!SPRITE_ID_PATTERN.test(id)) {
    throw new Error(`Invalid sprite id: ${spriteId}`)
  }
  return `${SPRITE_MEMORY_OWNER_PREFIX}${id}`
}

/** Whether `owner` names a sprite memory namespace. */
export function isSpriteMemoryOwner(owner: string): boolean {
  if (typeof owner !== 'string') return false
  return (
    owner.startsWith(SPRITE_MEMORY_OWNER_PREFIX) && owner.length > SPRITE_MEMORY_OWNER_PREFIX.length
  )
}

/** The sprite id encoded in `sprite:<id>`, or `null` for another namespace. */
export function spriteIdFromMemoryOwner(owner: string): string | null {
  return isSpriteMemoryOwner(owner) ? owner.slice(SPRITE_MEMORY_OWNER_PREFIX.length) : null
}
