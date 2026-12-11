/**
 * Where `node-oidc-provider` keeps its state: grants, sessions, interactions,
 * codes, refresh tokens, replay detections and dynamically registered clients.
 *
 * The provider owns the protocol and never hands out its own storage, so this
 * is the whole of what a store has to do. Both platform stores implement it.
 */
import type { Adapter, AdapterConstructor, AdapterPayload } from 'oidc-provider'

/** A provider model instance, exactly as the provider serialises it. */
export type OidcPayload = Record<string, unknown>

/** What the provider states about one instance besides its payload. */
export interface OidcPayloadFields {
  /** Seconds from now until the instance may be dropped. */
  expiresIn?: number
  grantId?: string
  userCode?: string
  uid?: string
}

export interface OidcPayloadStore {
  /** Inserts or replaces an instance by id. */
  put(
    model: string,
    id: string,
    payload: OidcPayload,
    fields: OidcPayloadFields,
    now: Date,
  ): Promise<void>
  /** The instance, with `consumed` set once it was consumed, or `undefined` when absent or expired. */
  find(model: string, id: string, now: Date): Promise<OidcPayload | undefined>
  findByUserCode(model: string, userCode: string, now: Date): Promise<OidcPayload | undefined>
  findByUid(model: string, uid: string, now: Date): Promise<OidcPayload | undefined>
  consume(model: string, id: string, now: Date): Promise<void>
  destroy(model: string, id: string): Promise<void>
  /** Ends every instance of one grant: the whole family of a refresh token. */
  revokeByGrantId(grantId: string): Promise<void>
}

interface Entry {
  model: string
  payload: OidcPayload
  expiresAt: number | null
  grantId?: string
  userCode?: string
  uid?: string
  consumedAt: Date | null
}

export class InMemoryOidcPayloadStore implements OidcPayloadStore {
  private readonly rows = new Map<string, Entry>()

  /** A payload with the time of its consumption, as the provider expects to read it. */
  private payload(entry: Entry): OidcPayload {
    return entry.consumedAt
      ? { ...entry.payload, consumed: Math.floor(entry.consumedAt.getTime() / 1000) }
      : entry.payload
  }

  private live(key: string, now: Date): Entry | undefined {
    const entry = this.rows.get(key)
    if (!entry) return undefined
    if (entry.expiresAt !== null && entry.expiresAt <= now.getTime()) {
      this.rows.delete(key)
      return undefined
    }
    return entry
  }

  private async by(
    model: string,
    field: 'userCode' | 'uid',
    value: string,
    now: Date,
  ): Promise<OidcPayload | undefined> {
    for (const [key, entry] of this.rows)
      if (entry.model === model && entry[field] === value) {
        const live = this.live(key, now)
        return live && this.payload(live)
      }
    return undefined
  }

  async put(
    model: string,
    id: string,
    payload: OidcPayload,
    fields: OidcPayloadFields,
    now: Date,
  ): Promise<void> {
    this.rows.set(`${model}\u0000${id}`, {
      model,
      payload,
      expiresAt: fields.expiresIn ? now.getTime() + fields.expiresIn * 1000 : null,
      grantId: fields.grantId,
      userCode: fields.userCode,
      uid: fields.uid,
      consumedAt: null,
    })
  }

  async find(model: string, id: string, now: Date): Promise<OidcPayload | undefined> {
    const entry = this.live(`${model}\u0000${id}`, now)
    return entry && this.payload(entry)
  }

  findByUserCode(model: string, userCode: string, now: Date): Promise<OidcPayload | undefined> {
    return this.by(model, 'userCode', userCode, now)
  }

  findByUid(model: string, uid: string, now: Date): Promise<OidcPayload | undefined> {
    return this.by(model, 'uid', uid, now)
  }

  async consume(model: string, id: string, now: Date): Promise<void> {
    const entry = this.rows.get(`${model}\u0000${id}`)
    if (entry) entry.consumedAt = now
  }

  async destroy(model: string, id: string): Promise<void> {
    this.rows.delete(`${model}\u0000${id}`)
  }

  async revokeByGrantId(grantId: string): Promise<void> {
    for (const [key, entry] of this.rows) if (entry.grantId === grantId) this.rows.delete(key)
  }

  /** How many instances are held, expired ones included until they are read. */
  size(): number {
    return this.rows.size
  }
}

export interface OidcAdapterHooks {
  /**
   * Called when the provider looks a `jti` up for replay detection and finds
   * it: a client assertion, or any other proof bound to a `jti`, was sent twice.
   */
  onAssertionReplay?(): void
  /**
   * Called when a refresh token is presented that had already been used. The
   * provider refuses it and ends its whole family; this only lets the response
   * say so.
   */
  onRefreshTokenReplay?(): void
}

/** `node-oidc-provider`'s storage contract, backed by an `OidcPayloadStore`. */
export function createOidcAdapter(
  store: OidcPayloadStore,
  hooks: OidcAdapterHooks = {},
): AdapterConstructor {
  return class PlatformOidcAdapter implements Adapter {
    constructor(private readonly model: string) {}

    async upsert(id: string, payload: AdapterPayload, expiresIn?: number): Promise<void> {
      // The provider names the index fields inside the payload, not beside it.
      await store.put(
        this.model,
        id,
        { ...payload },
        {
          ...(expiresIn === undefined ? {} : { expiresIn }),
          ...(payload.grantId ? { grantId: payload.grantId } : {}),
          ...(payload.userCode ? { userCode: payload.userCode } : {}),
          ...(payload.uid ? { uid: payload.uid } : {}),
        },
        new Date(),
      )
    }

    async find(id: string): Promise<AdapterPayload | undefined> {
      const found = await store.find(this.model, id, new Date())
      if (!found) return undefined
      // The provider looks a `jti` up before it stores one: finding it means a replay.
      if (this.model === 'ReplayDetection') hooks.onAssertionReplay?.()
      // A refresh token is used once and marked when it is. Presenting a marked
      // one is the replay the provider is about to refuse.
      if (this.model === 'RefreshToken' && found.consumed !== undefined)
        hooks.onRefreshTokenReplay?.()
      return { ...found } as AdapterPayload
    }

    async findByUserCode(userCode: string): Promise<AdapterPayload | undefined> {
      const found = await store.findByUserCode(this.model, userCode, new Date())
      return found ? ({ ...found } as AdapterPayload) : undefined
    }

    async findByUid(uid: string): Promise<AdapterPayload | undefined> {
      const found = await store.findByUid(this.model, uid, new Date())
      return found ? ({ ...found } as AdapterPayload) : undefined
    }

    async consume(id: string): Promise<void> {
      await store.consume(this.model, id, new Date())
    }

    async destroy(id: string): Promise<void> {
      await store.destroy(this.model, id)
    }

    async revokeByGrantId(grantId: string): Promise<void> {
      await store.revokeByGrantId(grantId)
    }
  }
}
