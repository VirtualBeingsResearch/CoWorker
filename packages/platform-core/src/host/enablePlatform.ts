/**
 * Turning the platform on for a Space.
 *
 * A Space is first a chat. It has documents, items and files only once one of
 * its governors asks for them: that is one row — `space_platform_configs` —
 * and everything the platform keeps in a Space hangs from it. Until then
 * nothing of the platform is written there, and `help` offers nothing that
 * would fail.
 *
 * Whoever asks is the same whoever it is for the host's own route: a person in
 * the client, or an agent through the action catalog.
 */
import { tr } from '@coworker/i18n'
import type { ActorContext } from '../account.js'
import { PlatformError } from '../errors.js'
import { DEFAULT_MAX_AGENT_HOP_DEPTH } from '../kernel/events.js'
import type { Kernel } from '../kernel/index.js'
import type { SpacePlatformConfig } from '../storage/index.js'
import { spaceUri, type PlatformModule } from '../uri.js'

/** The action that turns the platform on for a Space. */
export const ENABLE_PLATFORM = 'space.enable_platform'

const MODULES: readonly PlatformModule[] = ['im', 'doc', 'work', 'drive']

/** Reads the modules a client asked for, or all four when it asked for none. */
export function modulesAsked(asked: unknown): PlatformModule[] {
  if (
    asked !== undefined &&
    (!Array.isArray(asked) || !asked.every((module) => MODULES.includes(module as PlatformModule)))
  )
    throw PlatformError.invalid('modules', 'not_a_list_of_modules')
  // A Space is first a chat, and the order is the one the URI scheme names. Not asked, it is all four.
  return MODULES.filter(
    (module) =>
      asked === undefined || module === 'im' || (Array.isArray(asked) && asked.includes(module)),
  )
}

/** Whether the platform is on for a Space. */
export async function platformIsOn(
  kernel: Pick<Kernel, 'repos'>,
  spaceId: string,
): Promise<boolean> {
  return (await kernel.repos.spaceConfigs.get(spaceId)) !== undefined
}

/**
 * The refusal of anything the platform would write where it is not on. It
 * names what is missing, and nothing is said of the object.
 */
export function platformOff(spaceId: string): PlatformError {
  return new PlatformError('host_capability_unavailable', {
    message: tr('platform.error.space_platform_off'),
    details: { capability: 'platform_modules', space_id: spaceId },
  })
}

/**
 * Turns the platform on for a Space one of its governors asked it for.
 * Nothing is written when it already is.
 */
export async function enablePlatformFor(
  kernel: Pick<Kernel, 'repos' | 'after' | 'audit' | 'now'>,
  actor: ActorContext,
  spaceId: string,
  asked: unknown,
  /** The domain this host is the authority under, as the Space's configuration records it. */
  hostDomain: string,
): Promise<{ config: SpacePlatformConfig; enabled: boolean }> {
  const existing = await kernel.repos.spaceConfigs.get(spaceId)
  // Already on: nothing is written, and what is there is said.
  if (existing) return { config: existing, enabled: false }
  const modules = modulesAsked(asked)
  const at = kernel.now().toISOString()
  const config: SpacePlatformConfig = {
    space_id: spaceId,
    slug: null,
    host_domain: hostDomain,
    enabled_modules_json: JSON.stringify(modules),
    max_agent_hop_depth: DEFAULT_MAX_AGENT_HOP_DEPTH,
    migrated_to_json: null,
    created_at: at,
    updated_at: at,
  }
  await kernel.after.run(async () => {
    await kernel.repos.spaceConfigs.put(config)
    await kernel.audit.record({
      actor,
      space_id: spaceId,
      action: 'space.enable_platform',
      target_uri: spaceUri(spaceId),
      after: JSON.stringify({ modules }),
    })
  })
  return { config, enabled: true }
}
