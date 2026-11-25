export class ChannelAccessDeniedError extends Error {
  constructor(
    readonly channel: string,
    readonly participantId: string,
  ) {
    super(`Access denied for participant "${participantId}" on channel "${channel}"`)
    this.name = 'ChannelAccessDeniedError'
  }
}

export interface ChannelAccessRule {
  allowlist?: string[]
  denylist?: string[]
}

export class ChannelAccessPolicy {
  private readonly rules = new Map<string, ChannelAccessRule>()

  constructor(initial: Record<string, ChannelAccessRule> = {}) {
    for (const [channel, rule] of Object.entries(initial)) {
      this.setRule(channel, rule)
    }
  }

  setRule(channel: string, rule: ChannelAccessRule): void {
    this.rules.set(channel, {
      allowlist: rule.allowlist ? [...rule.allowlist] : undefined,
      denylist: rule.denylist ? [...rule.denylist] : undefined,
    })
  }

  isAllowed(channel: string, participantId: string): boolean {
    const rule = this.rules.get(channel)
    if (!rule) return true
    if (rule.denylist?.includes(participantId)) return false
    if (rule.allowlist && rule.allowlist.length > 0) {
      return rule.allowlist.includes(participantId)
    }
    return true
  }

  assertAllowed(channel: string, participantId: string): void {
    if (!this.isAllowed(channel, participantId)) {
      throw new ChannelAccessDeniedError(channel, participantId)
    }
  }
}
