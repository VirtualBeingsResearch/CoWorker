/**
 * Generic `code_job_done` contract of the trigger system.
 *
 * The code-execution implementation lives in a business plugin, so neither
 * `AgentRuntime`, `SpriteManager`, nor `LifecycleTriggerSource` may reference
 * the concrete runner type. They exchange these structural snapshots through a
 * `CodeJobEventSource` instead: the owning runtime publishes finished jobs of
 * its scope (see `ToolScopeContext.codeJobDone`) and its lifecycle trigger
 * source subscribes with `onJobFinished`.
 */

/** Terminal-state snapshot of one code job, as trigger matching sees it. */
export interface CodeJobDoneSnapshot {
  job_id: string
  language: 'node' | 'shell' | 'python'
  status: 'running' | 'done' | 'killed' | 'timed_out'
  exit_code: number | null
  stdout: string
  stderr: string
}

export type CodeJobDoneListener = (snapshot: CodeJobDoneSnapshot) => void

/** Read-only subscription view of finished code jobs (`code_job_done` events). */
export interface CodeJobEventSource {
  /**
   * Follows jobs reaching `done`, `killed`, or `timed_out`. The listener is
   * called exactly once per job; returning the function unsubscribes it.
   */
  onJobFinished(listener: CodeJobDoneListener): () => void
}

/**
 * Minimal in-process publisher used by a runtime owner (the main line, a
 * sprite) to funnel the finished jobs of its tool scope into its lifecycle
 * trigger source. Listener faults never affect other listeners.
 */
export class CodeJobEventHub implements CodeJobEventSource {
  private readonly listeners = new Set<CodeJobDoneListener>()

  publish(snapshot: CodeJobDoneSnapshot): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(snapshot)
      } catch {
        // A misbehaving observer must not affect the others or the job.
      }
    }
  }

  onJobFinished(listener: CodeJobDoneListener): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }
}
