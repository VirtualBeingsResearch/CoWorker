import {
  createImNodeIdentity,
  publicImIdentity,
  validatePrivateIdentity,
  type ImNodeIdentity,
} from '@virtualbeings/im-proto/wire'

export const HUMAN_ACTOR = 'default'
export const HUMAN_MAX_HOPS = 4
const CAPABILITIES = { participant: true, relay: false, host: true }

type CredentialRecord =
  | { readonly kind: 'grant'; readonly payload: unknown }
  | {
      readonly kind: 'api-key'
      readonly key?: string
      readonly env?: Readonly<Record<string, string>>
    }

/** Structural subset of the DSH credentials service. */
export interface HumanCredentials<Key extends string = string> {
  modifyRecord(
    key: Key,
    mutate: (current: CredentialRecord | undefined) => Promise<CredentialRecord | undefined>,
  ): Promise<CredentialRecord | undefined>
}

export async function loadHumanIdentity<Key extends string>(
  credentials: HumanCredentials<Key>,
  key: Key,
  expectedNodeId?: string,
): Promise<ImNodeIdentity> {
  const record = await credentials.modifyRecord(key, async (current) => {
    if (current) return undefined
    if (expectedNodeId) throw new Error('human_identity_missing')
    return {
      kind: 'grant',
      payload: await createImNodeIdentity({ actors: [HUMAN_ACTOR], capabilities: CAPABILITIES }),
    }
  })
  if (record?.kind !== 'grant') throw new Error('human_identity_invalid')
  const identity = await validatePrivateIdentity(record.payload)
  if (expectedNodeId && identity.node_id !== expectedNodeId) {
    throw new Error('human_identity_mismatch')
  }
  return {
    ...publicImIdentity(identity),
    capabilities: { ...CAPABILITIES },
    actors: [HUMAN_ACTOR],
    private_key: identity.private_key,
    enc_private_key: identity.enc_private_key,
  }
}
