/**
 * A partner that signs in with a key of its own — a CoWorker, a node, any
 * account's device — is an OAuth client, and the devices it has registered
 * are its client record.
 *
 * Nothing is written a second time for it. The provider asks for a client by
 * an account's id and is answered with the keys of the devices that account
 * has registered and not withdrawn, so `account_devices` stays the one place
 * a signing key is kept. A device that is withdrawn stops signing in with the
 * request that withdraws it; no other copy of its key has to be found first.
 *
 * A client the host configured by hand is answered as it was written, and
 * comes before anything derived here.
 */
import { createPublicKey, type JsonWebKey } from 'node:crypto'
import type { JSONWebKeySet } from 'jose'
import type { Adapter, AdapterConstructor, AdapterPayload } from 'oidc-provider'
import type { AccountService } from '../accounts.js'
import { createOidcAdapter, type OidcAdapterHooks, type OidcPayloadStore } from './payloadStore.js'

/** The signing keys an account's devices answer for, as the provider reads them. */
export interface DeviceKeySource {
  /** The keys of every device that may still sign in for the account, or `undefined` when there are none. */
  keys(accountId: string): Promise<JSONWebKeySet | undefined>
}

/** The length of an Ed25519 public key, written raw. */
const ED25519_PUBLIC_BYTES = 32

/**
 * An Ed25519 public key as a device registered it — raw in base64url, or as
 * PEM — in the one shape a key set states it.
 */
export function ed25519Jwk(registered: string, kid: string): JsonWebKey | undefined {
  try {
    const trimmed = registered.trim()
    if (trimmed.startsWith('-----BEGIN'))
      return { ...(createPublicKey(trimmed).export({ format: 'jwk' }) as JsonWebKey), kid }
    if (Buffer.from(trimmed, 'base64url').length !== ED25519_PUBLIC_BYTES) return undefined
    return { kty: 'OKP', crv: 'Ed25519', x: trimmed, kid }
  } catch {
    return undefined
  }
}

/** Reads the keys from where a device registers them. */
export function deviceKeysOf(
  accounts: Pick<AccountService, 'resolve' | 'listDevices'>,
): DeviceKeySource {
  return {
    async keys(accountId) {
      let account
      try {
        account = await accounts.resolve(accountId)
      } catch {
        return undefined
      }
      // A suspended account's devices sign in for nobody.
      if (account.status !== 'active') return undefined
      const mounted = (await accounts.listDevices(account.account_id)).filter(
        ({ revoked_at }) => !revoked_at,
      )
      const keys = mounted.flatMap(({ im_node_id, ed25519_pub }) => {
        const jwk = ed25519Jwk(ed25519_pub, im_node_id)
        return jwk ? [jwk] : []
      })
      return keys.length ? { keys } : undefined
    },
  }
}

/**
 * `node-oidc-provider`'s storage contract over a payload store, with the
 * account's devices answered as clients.
 */
export function createDeviceClientAdapter(
  store: OidcPayloadStore,
  devices: DeviceKeySource,
  hooks: OidcAdapterHooks = {},
): AdapterConstructor {
  const Records = createOidcAdapter(store, hooks)
  return class DeviceClientAdapter implements Adapter {
    private readonly records: Adapter

    constructor(private readonly model: string) {
      this.records = new Records(model)
    }

    find(id: string): ReturnType<Adapter['find']> {
      return this.records.find(id).then((written) => {
        if (written || this.model !== 'Client') return written
        // A device asks for tokens in its own name and for nothing that redirects to it.
        return devices.keys(id).then((jwks) =>
          jwks
            ? ({
                client_id: id,
                client_name: 'Registered device',
                token_endpoint_auth_method: 'private_key_jwt',
                grant_types: ['client_credentials'],
                response_types: [],
                redirect_uris: [],
                jwks,
              } as AdapterPayload)
            : undefined,
        )
      })
    }

    upsert(id: string, payload: AdapterPayload, expiresIn?: number): ReturnType<Adapter['upsert']> {
      return this.records.upsert(id, payload, expiresIn)
    }

    findByUserCode(userCode: string): ReturnType<Adapter['findByUserCode']> {
      return this.records.findByUserCode(userCode)
    }

    findByUid(uid: string): ReturnType<Adapter['findByUid']> {
      return this.records.findByUid(uid)
    }

    consume(id: string): ReturnType<Adapter['consume']> {
      return this.records.consume(id)
    }

    destroy(id: string): ReturnType<Adapter['destroy']> {
      return this.records.destroy(id)
    }

    revokeByGrantId(grantId: string): ReturnType<Adapter['revokeByGrantId']> {
      return this.records.revokeByGrantId(grantId)
    }
  }
}
