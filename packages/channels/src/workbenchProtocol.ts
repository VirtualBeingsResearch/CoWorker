/**
 * Participant prefixes that speak the Desktop/Workbench protocol.
 *
 * Only `coworker-dsh` remains: the legacy Electron `coworker-desktop:` client
 * was retired together with its snapshot registry, so those identities are no
 * longer treated as Workbench participants.
 */
export const DESKTOP_PARTICIPANT_PREFIXES = ['coworker-dsh:'] as const

export function isDesktopProtocolParticipant(participantId: string): boolean {
  return DESKTOP_PARTICIPANT_PREFIXES.some((prefix) => participantId.startsWith(prefix))
}

const MAX_ACTOR_ID_LENGTH = 64
/** Lower-case identifier made of the characters an actor ID may carry. */
const ACTOR_ID_PATTERN = /^[a-z0-9][a-z0-9._:-]*$/

/**
 * Whether a client-supplied actor ID is a safe identifier.
 *
 * The protocol used to accept only `local`, `codex`, and `claude`. Dynamic
 * Workbench presets need their own IDs (`dsh:standard`, ...), so the format is
 * validated instead of the value being enumerated. The ID is also part of a
 * persisted path, so traversal and separators are rejected outright.
 */
export function isValidDesktopActorId(value: string): boolean {
  if (!value || value.length > MAX_ACTOR_ID_LENGTH) return false
  if (value.includes('/') || value.includes('\\') || value.includes('..')) return false
  return ACTOR_ID_PATTERN.test(value)
}
