import { tr } from '@coworker/core'
import { ChannelAccessDeniedError as ChannelAccessDeniedErrorBase } from '@coworker/channel-contracts'

export type AccessDirection = 'inbound' | 'outbound'

/**
 * Transport-safe notice a channel sends back when the inbound policy rejects a
 * sender (Python `channels/access.py::inbound_access_denied_message`).
 */
export function inboundAccessDeniedMessage(): string {
  return tr('channel.access.inbound_denied_reply')
}

/**
 * Localized throw-site of the contract-level denial error: the registry throws
 * this so the message reads in the active locale, while channel plugins catch
 * (and re-identify) the base class from `@coworker/channel-contracts`.
 */
export class ChannelAccessDeniedError extends ChannelAccessDeniedErrorBase {
  constructor(channel: string, participantId: string) {
    super(
      channel,
      participantId,
      tr('api.message.channel_access_denied', { channel, participant: participantId }),
    )
  }
}

export interface ChannelAccessRule {
  allowlist?: string[]
  denylist?: string[]
  inbound_allow?: string[]
  inbound_deny?: string[]
  outbound_allow?: string[]
  outbound_deny?: string[]
}

/**
 * Convert an `fnmatchcase`-style glob pattern (`*`, `?`, `[abc]`, `[!abc]`) into a RegExp.
 */
function globToRegExp(pattern: string): RegExp {
  let regex = '^'
  let i = 0
  while (i < pattern.length) {
    const ch = pattern[i]!
    if (ch === '*') {
      regex += '.*'
      i += 1
    } else if (ch === '?') {
      regex += '.'
      i += 1
    } else if (ch === '[') {
      let j = i + 1
      if (j < pattern.length && pattern[j] === '!') j += 1
      if (j < pattern.length && pattern[j] === ']') j += 1
      while (j < pattern.length && pattern[j] !== ']') j += 1
      if (j >= pattern.length) {
        regex += '\\['
        i += 1
      } else {
        let stuff = pattern.slice(i + 1, j).replace(/\\/g, '\\\\')
        if (stuff.startsWith('!')) {
          stuff = `^${stuff.slice(1)}`
        } else if (stuff.startsWith('^')) {
          stuff = `\\${stuff}`
        }
        regex += `[${stuff}]`
        i = j + 1
      }
    } else {
      regex += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      i += 1
    }
  }
  regex += '$'
  return new RegExp(regex, 's')
}

export function matchGlob(value: string, pattern: string): boolean {
  if (!pattern.includes('*') && !pattern.includes('?') && !pattern.includes('[')) {
    return value === pattern
  }
  return globToRegExp(pattern).test(value)
}

function normalizeList(list: string[] | undefined): string[] | undefined {
  if (!list) return undefined
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of list) {
    const trimmed = String(item).trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
  }
  return out
}

export class ChannelAccessPolicy {
  private readonly rules = new Map<string, ChannelAccessRule>()

  constructor(initial: Record<string, ChannelAccessRule> = {}) {
    this.replaceAll(initial)
  }

  setRule(channel: string, rule: ChannelAccessRule): void {
    const name = channel.trim()
    if (!name) return
    this.rules.set(name, {
      allowlist: normalizeList(rule.allowlist),
      denylist: normalizeList(rule.denylist),
      inbound_allow: normalizeList(rule.inbound_allow),
      inbound_deny: normalizeList(rule.inbound_deny),
      outbound_allow: normalizeList(rule.outbound_allow),
      outbound_deny: normalizeList(rule.outbound_deny),
    })
  }

  replaceAll(initial: Record<string, ChannelAccessRule>): void {
    this.rules.clear()
    for (const [channel, rule] of Object.entries(initial)) {
      if (rule && typeof rule === 'object') {
        this.setRule(channel, rule)
      }
    }
  }

  snapshot(): Record<string, ChannelAccessRule> {
    const out: Record<string, ChannelAccessRule> = {}
    for (const [k, v] of this.rules.entries()) {
      out[k] = { ...v }
    }
    return out
  }

  private matchesAny(participantId: string, patterns: string[] | undefined): boolean {
    if (!patterns || patterns.length === 0) return false
    return patterns.some((p) => matchGlob(participantId, p))
  }

  allows(channel: string, direction: AccessDirection, participantId: string): boolean {
    const rule = this.rules.get(channel)
    if (!rule) return true
    const dirDeny = direction === 'inbound' ? rule.inbound_deny : rule.outbound_deny
    const dirAllow = direction === 'inbound' ? rule.inbound_allow : rule.outbound_allow
    if (this.matchesAny(participantId, dirDeny) || this.matchesAny(participantId, rule.denylist)) {
      return false
    }
    const effectiveAllow =
      dirAllow && dirAllow.length > 0
        ? dirAllow
        : rule.allowlist && rule.allowlist.length > 0
          ? rule.allowlist
          : undefined
    if (effectiveAllow && effectiveAllow.length > 0) {
      return this.matchesAny(participantId, effectiveAllow)
    }
    return true
  }

  isAllowed(
    channel: string,
    participantId: string,
    direction: AccessDirection = 'outbound',
  ): boolean {
    return this.allows(channel, direction, participantId)
  }

  assertAllowed(
    channel: string,
    participantId: string,
    direction: AccessDirection = 'inbound',
  ): void {
    if (!this.allows(channel, direction, participantId)) {
      throw new ChannelAccessDeniedError(channel, participantId)
    }
  }
}
