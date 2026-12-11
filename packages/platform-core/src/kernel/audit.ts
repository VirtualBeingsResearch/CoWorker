/**
 * What was done, by whom and to what, written once and never changed.
 *
 * Every write of a service leaves one entry, in the same transaction as the
 * write. What an entry says about the object is the service's own short data
 * (which field went from what to what) and never prose: it is read back by
 * people who read any language, and by tools.
 */
import type { ActorContext } from '../account.js'
import { newAuditId } from '../ids.js'
import type { PlatformRepositories } from '../storage/store.js'

export interface AuditPlan {
  actor: ActorContext
  space_id: string
  /** What was done, as `<object>.<change>`: `doc.patch_blocks`, `proposal.approve`. */
  action: string
  target_uri: string
  /** The object as it was, and as it is now. */
  before?: string | null
  after?: string | null
  proposal_id?: string | null
}

export class AuditRecorder {
  constructor(
    private readonly repos: Pick<PlatformRepositories, 'audit'>,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async record(plan: AuditPlan): Promise<void> {
    await this.repos.audit.append({
      audit_id: newAuditId(),
      space_id: plan.space_id,
      actor_id: plan.actor.account_id,
      actor_kind: plan.actor.kind,
      action: plan.action,
      target_uri: plan.target_uri,
      before_summary: plan.before ?? null,
      after_summary: plan.after ?? null,
      proposal_id: plan.proposal_id ?? null,
      created_at: this.now().toISOString(),
    })
  }
}
