import { createHash, timingSafeEqual } from 'node:crypto'

export const PRIMARY_TOKEN_NAME = 'api'

function digest(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest()
}

function constantTimeMatch(provided: string, expected: string): boolean {
  if (!expected) return false
  return timingSafeEqual(digest(provided), digest(expected))
}

export function extractBearerToken(authorization: string | undefined | null): string | null {
  if (!authorization) return null
  const idx = authorization.indexOf(' ')
  if (idx <= 0) return null
  const scheme = authorization.slice(0, idx).toLowerCase()
  if (scheme !== 'bearer') return null
  const token = authorization.slice(idx + 1).trim()
  return token || null
}

export type TokenChangeListener = (primaryToken: string, explicit: boolean) => void

/**
 * Single source of truth for communication tokens across HTTP API, Admin API,
 * OpenAI-compat channel, and Relay client (eliminating wiring drift).
 */
export class CommunicationTokenRegistry {
  private primaryToken: string
  private primaryExplicit: boolean
  private extraTokens: Record<string, string>
  private readonly listeners = new Set<TokenChangeListener>()

  constructor(
    init: {
      primaryToken?: string
      explicit?: boolean
      extraTokens?: Record<string, string>
    } = {},
  ) {
    this.primaryToken = init.primaryToken?.trim() ?? ''
    this.primaryExplicit = init.explicit ?? this.primaryToken.length > 0
    this.extraTokens = { ...(init.extraTokens ?? {}) }
  }

  get primary(): string {
    return this.primaryToken
  }

  get isExplicit(): boolean {
    return this.primaryExplicit
  }

  get hasAnyToken(): boolean {
    return this.primaryToken.length > 0 || Object.keys(this.extraTokens).length > 0
  }

  getExtraToken(name: string): string | null {
    return this.extraTokens[name] ?? null
  }

  listExtraTokens(): Record<string, string> {
    return { ...this.extraTokens }
  }

  setPrimary(token: string, explicit?: boolean): void {
    this.primaryToken = token.trim()
    this.primaryExplicit = explicit ?? this.primaryToken.length > 0
    for (const listener of this.listeners) {
      listener(this.primaryToken, this.primaryExplicit)
    }
  }

  setExtraTokens(tokens: Record<string, string>): void {
    const next: Record<string, string> = {}
    for (const [k, v] of Object.entries(tokens)) {
      const cleaned = v.trim()
      if (k.trim() && cleaned) next[k.trim()] = cleaned
    }
    this.extraTokens = next
  }

  onPrimaryChange(listener: TokenChangeListener): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  resolveTokenName(
    authorization: string | undefined | null,
  ): { ok: true; name: string } | { ok: false; status: 401 | 503 } {
    const provided = extractBearerToken(authorization)
    if (!provided) return { ok: false, status: 401 }
    if (!this.hasAnyToken) return { ok: false, status: 503 }
    if (this.primaryToken && constantTimeMatch(provided, this.primaryToken)) {
      return { ok: true, name: PRIMARY_TOKEN_NAME }
    }
    for (const [name, secret] of Object.entries(this.extraTokens)) {
      if (constantTimeMatch(provided, secret)) {
        return { ok: true, name }
      }
    }
    return { ok: false, status: 401 }
  }

  matches(authorization: string | undefined | null): boolean {
    return this.resolveTokenName(authorization).ok
  }
}
