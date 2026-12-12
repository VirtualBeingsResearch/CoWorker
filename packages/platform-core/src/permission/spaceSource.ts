/**
 * Reads Spaces from the one place that owns them: the host's `im-proto`
 * `RoomService`. The platform keeps no Space, member or Tag table of its own.
 */
import type { RoomService } from '@virtualbeings/im-proto/node'
import { type RoomRecord, type SpaceLifecycleHooks } from '@virtualbeings/im-proto/node'
import { spaceSnapshotOf, type SpaceNaming, type SpaceSnapshot } from './model.js'

/** The authoritative `im-proto` Space record, or `undefined` when this host does not host it. */
export interface SpaceRecordSource {
  read(spaceId: string): Promise<RoomRecord | undefined>
}

/** The part of a Space record the permission model reads. */
export interface SpaceReader {
  space(spaceId: string): Promise<SpaceSnapshot | undefined>
}

export type SpaceLifecycleListener = Required<SpaceLifecycleHooks>

/** Fans the notifications of one `RoomService` out to every consumer that derives state from a Space. */
export interface SpaceLifecycleHub {
  /** Hand this to `new RoomService({ lifecycle })`. */
  readonly hooks: SpaceLifecycleHooks
  /** Returns a function that stops the notifications. */
  subscribe(listener: Partial<SpaceLifecycleListener>): () => void
}

export function createSpaceLifecycleHub(): SpaceLifecycleHub {
  const listeners = new Set<Partial<SpaceLifecycleListener>>()
  // Every listener is told, whatever another one does. `RoomService` awaits the result.
  const settle = (calls: Array<void | Promise<void>>) =>
    Promise.allSettled(calls).then(() => undefined)
  return {
    hooks: {
      onSpaceStateChanged: (spaceId, version) =>
        settle([...listeners].map((listener) => listener.onSpaceStateChanged?.(spaceId, version))),
      onSpaceTagDeleted: (spaceId, tagId) =>
        settle([...listeners].map((listener) => listener.onSpaceTagDeleted?.(spaceId, tagId))),
      onSpaceMemberRemoved: (spaceId, memberId) =>
        settle(
          [...listeners].map((listener) => listener.onSpaceMemberRemoved?.(spaceId, memberId)),
        ),
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
}

/**
 * Serves Space snapshots. A snapshot is kept until `im-proto` reports a change
 * to its Space, and its state version is compared on every read as well, so a
 * host that forgot to wire the notifications still never serves a stale one. A
 * member removed from a Space therefore loses access before the removing write
 * even returns.
 */
export class ImSpaceSource implements SpaceRecordSource, SpaceReader {
  private readonly cache = new Map<string, SpaceSnapshot>()
  private readonly unsubscribe: (() => void) | undefined

  constructor(
    private readonly rooms: () => RoomService | undefined,
    lifecycle?: SpaceLifecycleHub,
    /** How the host names its accounts, when it does not name them by their account ids. */
    private readonly naming?: SpaceNaming,
  ) {
    const forget = (spaceId: string) => this.forget(spaceId)
    this.unsubscribe = lifecycle?.subscribe({
      onSpaceStateChanged: forget,
      onSpaceTagDeleted: forget,
      onSpaceMemberRemoved: forget,
    })
  }

  async read(spaceId: string): Promise<RoomRecord | undefined> {
    return this.rooms()?.hostedRoom(spaceId)
  }

  async space(spaceId: string): Promise<SpaceSnapshot | undefined> {
    const version = this.rooms()?.hostedRoomVersion(spaceId)
    // Not hosted here. The caller answers as if the Space did not exist.
    if (version === undefined) {
      this.cache.delete(spaceId)
      return undefined
    }
    const cached = this.cache.get(spaceId)
    if (cached?.room_state_version === version) return cached
    const record = await this.read(spaceId)
    if (!record || record.kind !== 'space') return undefined
    const snapshot = spaceSnapshotOf(record, this.naming)
    this.cache.set(spaceId, snapshot)
    return snapshot
  }

  forget(spaceId: string): void {
    this.cache.delete(spaceId)
  }

  close(): void {
    this.unsubscribe?.()
    this.cache.clear()
  }
}
