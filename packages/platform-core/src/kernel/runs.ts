/**
 * Work runs: the progress of a piece of work on an object.
 *
 * A run is the same record for whoever does the work. It says what stage the
 * work is at in the collaborator's own words, and keeps its steps in order,
 * with who reported each of them. A step has one number in a run: the same
 * step reported again replaces itself, and another step at a number that is
 * taken is refused.
 *
 * A run that has finished is a record of what happened, and is not rewritten.
 * Its steps may still grow, because a report that arrives late is still a
 * report.
 *
 * Whoever may comment on the object may report on it. Whoever may see the
 * object may read what was reported.
 */
import type { ActorContext } from '../account.js'
import { PLATFORM_EVENT } from '../events.js'
import { PlatformError } from '../errors.js'
import { newRunId, newStepId } from '../ids.js'
import {
  WORK_RUN_STATUSES,
  WORK_STEP_STATUSES,
  type WorkRun,
  type WorkRunStatus,
  type WorkRunStep,
  type WorkStepStatus,
} from '../storage/kernel.js'
import type { PlatformRepositories } from '../storage/store.js'
import { spaceIdOf } from '../uri.js'
import type { AfterCommit } from './afterCommit.js'
import type { AuditRecorder } from './audit.js'
import type { DomainEventBus } from './events.js'
import type { ObjectAccess } from './modules.js'

const TITLE_MAX = 200
const PHASE_MAX = 100
const LABEL_MAX = 200
const SUMMARY_MAX = 4000
const DETAIL_MAX = 4000
const REF_MAX = 200

export interface StartRunInput {
  space_id: string
  target_uri: string
  title: string
  status?: WorkRunStatus
  /** A stage in the collaborator's own words, such as 「定位根因」. */
  phase_label?: string | null
  /** Where the work is kept elsewhere: a session, a pipeline, a build. */
  external_session_ref?: string | null
  artifacts?: unknown[]
}

export interface UpdateRunInput {
  status?: WorkRunStatus
  phase_label?: string | null
  summary?: string
  artifacts?: unknown[]
}

export interface StepInput {
  /** The step reported again. A new one is made when none is named. */
  step_id?: string
  /** Where the step stands in the run. After the last one when not said. */
  seq?: number
  label: string
  status?: WorkStepStatus
  detail?: string | null
}

export interface WorkRunServiceDependencies {
  repos: Pick<PlatformRepositories, 'runs'>
  access: ObjectAccess
  audit: AuditRecorder
  after: AfterCommit
  events: DomainEventBus
  now?: () => Date
}

const FINISHED: readonly WorkRunStatus[] = ['completed', 'failed']

export class WorkRunService {
  private readonly now: () => Date

  constructor(private readonly deps: WorkRunServiceDependencies) {
    this.now = deps.now ?? (() => new Date())
  }

  async start(actor: ActorContext, input: StartRunInput): Promise<WorkRun> {
    await this.require(actor, input.space_id, input.target_uri, 'comment')
    const status =
      input.status === undefined ? 'in_progress' : oneOf(input.status, WORK_RUN_STATUSES, 'status')
    const at = this.now().toISOString()
    return this.deps.after.run(async (schedule) => {
      const run: WorkRun = {
        run_id: newRunId(),
        space_id: input.space_id,
        target_uri: input.target_uri,
        actor_id: actor.account_id,
        title: needed(input.title, 'title', TITLE_MAX),
        status,
        phase_label: optional(input.phase_label, 'phase_label', PHASE_MAX),
        summary: '',
        external_session_ref: optional(input.external_session_ref, 'external_session_ref', REF_MAX),
        artifacts: listOf(input.artifacts, 'artifacts'),
        started_at: at,
        finished_at: FINISHED.includes(status) ? at : null,
        updated_at: at,
      }
      await this.deps.repos.runs.putRun(run)
      await this.deps.audit.record({
        actor,
        space_id: run.space_id,
        action: 'work.run.start',
        target_uri: run.target_uri,
        after: JSON.stringify({ run_id: run.run_id, status: run.status }),
      })
      schedule(() => this.tell(actor, run, {}))
      return run
    })
  }

  async update(actor: ActorContext, runId: string, patch: UpdateRunInput): Promise<WorkRun> {
    const run = await this.run(runId)
    await this.require(actor, run.space_id, run.target_uri, 'comment')
    // What finished is a record. It is not brought back by editing it.
    if (FINISHED.includes(run.status)) throw new PlatformError('block_or_version_conflict')
    const status =
      patch.status === undefined ? run.status : oneOf(patch.status, WORK_RUN_STATUSES, 'status')
    const at = this.now().toISOString()
    return this.deps.after.run(async (schedule) => {
      const before = JSON.stringify({ status: run.status, phase_label: run.phase_label })
      const changed: WorkRun = {
        ...run,
        status,
        phase_label:
          patch.phase_label === undefined
            ? run.phase_label
            : optional(patch.phase_label, 'phase_label', PHASE_MAX),
        summary:
          patch.summary === undefined
            ? run.summary
            : blankable(patch.summary, 'summary', SUMMARY_MAX),
        artifacts:
          patch.artifacts === undefined ? run.artifacts : listOf(patch.artifacts, 'artifacts'),
        finished_at: FINISHED.includes(status) ? (run.finished_at ?? at) : null,
        updated_at: at,
      }
      await this.deps.repos.runs.putRun(changed)
      await this.deps.audit.record({
        actor,
        space_id: run.space_id,
        action: 'work.run.update',
        target_uri: run.target_uri,
        before,
        after: JSON.stringify({ status: changed.status, phase_label: changed.phase_label }),
      })
      schedule(() => this.tell(actor, changed, {}))
      return changed
    })
  }

  async step(actor: ActorContext, runId: string, input: StepInput): Promise<WorkRunStep> {
    const run = await this.run(runId)
    await this.require(actor, run.space_id, run.target_uri, 'comment')
    const known = input.step_id ? await this.deps.repos.runs.getStep(input.step_id) : undefined
    // A step is reported again in its own run, and in no other.
    if (input.step_id && (!known || known.run_id !== run.run_id))
      throw new PlatformError('not_found')
    const steps = await this.deps.repos.runs.listSteps(run.run_id)
    const seq = known ? known.seq : (input.seq ?? (steps.at(-1)?.seq ?? 0) + 1)
    if (!Number.isSafeInteger(seq) || seq < 1)
      throw PlatformError.invalid('seq', 'not_a_step_number')
    // A step reported again keeps the number it was first reported at.
    if (known && input.seq !== undefined && input.seq !== known.seq)
      throw PlatformError.invalid('seq', 'the_step_keeps_its_number')
    const at = this.now().toISOString()
    return this.deps.after.run(async (schedule) => {
      const step: WorkRunStep = {
        step_id: known?.step_id ?? newStepId(),
        run_id: run.run_id,
        seq,
        label: needed(input.label, 'label', LABEL_MAX),
        status:
          input.status === undefined
            ? 'completed'
            : oneOf(input.status, WORK_STEP_STATUSES, 'status'),
        detail: optional(input.detail, 'detail', DETAIL_MAX),
        // Whoever reports the step, which may be someone other than who started the run.
        actor_id: actor.account_id,
        timestamp: at,
      }
      await this.deps.repos.runs.putStep(step)
      await this.deps.audit.record({
        actor,
        space_id: run.space_id,
        action: known ? 'work.run.step_update' : 'work.run.step',
        target_uri: run.target_uri,
        after: JSON.stringify({ run_id: run.run_id, seq, status: step.status }),
      })
      schedule(() => this.tell(actor, run, { step_id: step.step_id, seq }))
      return step
    })
  }

  async list(actor: ActorContext, targetUri: string): Promise<WorkRun[]> {
    await this.require(actor, spaceIdOf(targetUri), targetUri, 'view')
    return this.deps.repos.runs.listRuns(spaceIdOf(targetUri)!, targetUri)
  }

  async steps(actor: ActorContext, runId: string): Promise<WorkRunStep[]> {
    const run = await this.run(runId)
    await this.require(actor, run.space_id, run.target_uri, 'view')
    return this.deps.repos.runs.listSteps(runId)
  }

  private async run(runId: string): Promise<WorkRun> {
    const run = await this.deps.repos.runs.getRun(runId)
    if (!run) throw new PlatformError('not_found')
    return run
  }

  /** The object has to be of a Space, and the account has to hold `level` on it. */
  private async require(
    actor: ActorContext,
    spaceId: string | null,
    targetUri: string,
    level: 'view' | 'comment',
  ): Promise<void> {
    // An address that is no object is refused as one that may not be seen, not named.
    if (!spaceId || !(await this.deps.access.can(actor, targetUri, level).catch(() => false)))
      throw PlatformError.denied(level)
  }

  private async tell(
    actor: ActorContext,
    run: WorkRun,
    extra: Record<string, unknown>,
  ): Promise<void> {
    await this.deps.events.emit({
      event_type: PLATFORM_EVENT.WORK_RUN_UPDATED,
      actor,
      space_id: run.space_id,
      object_uri: run.target_uri,
      payload: { run_id: run.run_id, status: run.status, ...extra },
    })
  }
}

/** Text that is text, and not longer than it may be. */
const words = (text: unknown, parameter: string, max: number): string => {
  if (typeof text !== 'string') throw PlatformError.invalid(parameter, 'not_text')
  if (text.length > max) throw PlatformError.invalid(parameter, 'too_long')
  return text
}

/** Text that has to say something. */
const needed = (text: unknown, parameter: string, max: number): string => {
  const flat = words(text, parameter, max).trim()
  if (!flat.length) throw PlatformError.invalid(parameter, 'empty')
  return flat
}

/** Text that may be left out, and that is nothing when it was only whitespace. */
const optional = (text: unknown, parameter: string, max: number): string | null => {
  if (text === undefined || text === null) return null
  const flat = words(text, parameter, max).trim()
  return flat.length ? flat : null
}

/** Text that may be left out or emptied, and that is `''` when it was. */
const blankable = (text: unknown, parameter: string, max: number): string =>
  optional(text, parameter, max) ?? ''

const listOf = (value: unknown, parameter: string): unknown[] => {
  if (value === undefined) return []
  if (!Array.isArray(value)) throw PlatformError.invalid(parameter, 'not_a_list')
  return value
}

function oneOf<T extends string>(value: T, allowed: readonly T[], parameter: string): T {
  if (!allowed.includes(value)) throw PlatformError.invalid(parameter, 'unknown_value')
  return value
}
