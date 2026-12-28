import { generateRelayCommunicationToken } from '@coworker/im-runtime/relay/crypto'
import { tr } from '@coworker/core'
import type { CommunicationTokenRegistry } from '@coworker/core'

/** Stable names for extra communication tokens on the OpenAI channel. */
export const OPENAI_PREFIX = 'openai:'
export const PRIMARY_TOKEN_NAME = 'api'
export const CONTROL_TOKEN_NAME = 'control'
export const RESERVED_TOKEN_NAMES: ReadonlySet<string> = new Set([
  PRIMARY_TOKEN_NAME,
  CONTROL_TOKEN_NAME,
])
const TOKEN_NAME_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/

export const CONTROL_PARTICIPANT_ID = `${OPENAI_PREFIX}${CONTROL_TOKEN_NAME}`
export const PRIMARY_PARTICIPANT_ID = `${OPENAI_PREFIX}${PRIMARY_TOKEN_NAME}`

export function participantIdForTokenName(name: string): string {
  return `${OPENAI_PREFIX}${name}`
}

export function tokenNameFromParticipant(participantId: string): string | null {
  if (!participantId.startsWith(OPENAI_PREFIX)) return null
  return participantId.slice(OPENAI_PREFIX.length) || null
}

/** Validate an extra-token short name; `api` and `control` are reserved for the runtime. */
export function validateTokenName(name: string): string {
  const cleaned = name.trim()
  if (!TOKEN_NAME_PATTERN.test(cleaned)) {
    throw new Error(tr('config.api.token_name_invalid', { name }))
  }
  if (RESERVED_TOKEN_NAMES.has(cleaned)) {
    throw new Error(tr('config.api.token_name_reserved', { name: cleaned }))
  }
  return cleaned
}

/**
 * Short-name → secret map for OpenAI-channel extras (Python `ExtraTokenStore`).
 *
 * The primary token is not part of it: `api` and `control` are reserved and
 * can be neither issued, rotated, nor revoked through the control address.
 */
export interface ExtraTokenStore {
  /** Sorted short names. */
  names(): string[]
  has(name: string): boolean
  /**
   * False when secrets issued here cannot reach the HTTP token registry, so
   * the channel refuses to hand out a token the API would reject.
   */
  readonly writable: boolean
  issue(name: string): Promise<string> | string
  rotate(name: string): Promise<string> | string
  revoke(name: string): Promise<void> | void
}

function sortedNames(tokens: Record<string, string>): string[] {
  return Object.keys(tokens).sort()
}

/**
 * In-memory store. `onChange` receives the full snapshot after every mutation,
 * which is how a host persists tokens or mirrors them into another registry.
 */
export class InMemoryExtraTokenStore implements ExtraTokenStore {
  private tokens: Record<string, string>
  private readonly onChange?: (snapshot: Record<string, string>) => void | Promise<void>

  constructor(
    initial: Record<string, string> = {},
    options: { onChange?: (snapshot: Record<string, string>) => void | Promise<void> } = {},
  ) {
    this.tokens = { ...initial }
    this.onChange = options.onChange
    this.writable = options.onChange !== undefined
  }

  readonly writable: boolean

  snapshot(): Record<string, string> {
    return { ...this.tokens }
  }

  names(): string[] {
    return sortedNames(this.tokens)
  }

  has(name: string): boolean {
    return Object.prototype.hasOwnProperty.call(this.tokens, name)
  }

  replace(tokens: Record<string, string>): void {
    const cleaned: Record<string, string> = {}
    for (const [name, secret] of Object.entries(tokens)) {
      const value = String(secret).trim()
      if (value) cleaned[validateTokenName(name)] = value
    }
    this.tokens = cleaned
  }

  async issue(name: string): Promise<string> {
    const cleaned = validateTokenName(name)
    if (this.has(cleaned)) throw new Error(cleaned)
    const secret = generateRelayCommunicationToken()
    this.tokens[cleaned] = secret
    await this.flush()
    return secret
  }

  async rotate(name: string): Promise<string> {
    const cleaned = validateTokenName(name)
    if (!this.has(cleaned)) throw new Error(cleaned)
    const secret = generateRelayCommunicationToken()
    this.tokens[cleaned] = secret
    await this.flush()
    return secret
  }

  async revoke(name: string): Promise<void> {
    const cleaned = validateTokenName(name)
    if (!this.has(cleaned)) throw new Error(cleaned)
    delete this.tokens[cleaned]
    await this.flush()
  }

  private async flush(): Promise<void> {
    if (this.onChange) await this.onChange(this.snapshot())
  }
}

/**
 * Store that reads and writes the live `CommunicationTokenRegistry`.
 *
 * A token issued here is accepted by the OpenAI-compatible HTTP layer at
 * once, and extras replaced through the admin API stay visible to the
 * channel. `onChange` still receives every snapshot so the host can persist it.
 */
export function createRegistryExtraTokenStore(
  tokens: CommunicationTokenRegistry,
  options: { onChange?: (snapshot: Record<string, string>) => void | Promise<void> } = {},
): ExtraTokenStore {
  const write = async (next: Record<string, string>): Promise<void> => {
    tokens.setExtraTokens(next)
    if (options.onChange) await options.onChange({ ...next })
  }
  return {
    writable: true,
    names: () => sortedNames(tokens.listExtraTokens()),
    has: (name) => tokens.getExtraToken(name) !== null,
    issue: async (name) => {
      const cleaned = validateTokenName(name)
      if (tokens.getExtraToken(cleaned) !== null) throw new Error(cleaned)
      const secret = generateRelayCommunicationToken()
      await write({ ...tokens.listExtraTokens(), [cleaned]: secret })
      return secret
    },
    rotate: async (name) => {
      const cleaned = validateTokenName(name)
      if (tokens.getExtraToken(cleaned) === null) throw new Error(cleaned)
      const secret = generateRelayCommunicationToken()
      await write({ ...tokens.listExtraTokens(), [cleaned]: secret })
      return secret
    },
    revoke: async (name) => {
      const cleaned = validateTokenName(name)
      if (tokens.getExtraToken(cleaned) === null) throw new Error(cleaned)
      const next = { ...tokens.listExtraTokens() }
      delete next[cleaned]
      await write(next)
    },
  }
}
