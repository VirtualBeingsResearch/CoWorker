import { tr } from '@coworker/i18n'
import type { InboxWatcher } from '../runtime/inboxWatcher.js'
import type { ContextBudgetSnapshotLike, ShortTermMemory } from './shortTerm.js'
import type { SystemPromptBuilder } from './systemPrompt.js'
import { estimateTextTokens } from './tokenUtils.js'
import { getLogger } from '../logger.js'

const log = getLogger('core.contextBudget')

export const DEFAULT_BUDGET_THRESHOLD = 0.19

export type ContextBudgetSnapshot = ContextBudgetSnapshotLike

/**
 * Measures model-authored context weight (`model pins + data/thinking.md`) against
 * `shortTerm.maxTokens` whenever `compressGeneration` advances, pushing a non-waking
 * `context_budget` notice when exceeding `threshold`. Mirrors
 * `src/coworker/memory/context_budget.py`.
 */
export class ContextBudgetMonitor {
  snapshot: ContextBudgetSnapshot | null = null
  private generation: number | null = null
  private pendingEventId: string | null = null
  private readonly threshold: number

  constructor(
    private readonly shortTerm: ShortTermMemory,
    private readonly promptBuilder: SystemPromptBuilder,
    private readonly inbox: InboxWatcher,
    options: { threshold?: number } = {},
  ) {
    const raw = options.threshold ?? DEFAULT_BUDGET_THRESHOLD
    if (!Number.isFinite(raw) || raw <= 0 || raw >= 1) {
      throw new Error('Context budget threshold must be strictly between 0 and 1')
    }
    this.threshold = raw
  }

  onCycle(): void {
    const gen = this.shortTerm.compressGeneration
    if (gen === this.generation) return
    if (this.generation !== null) {
      this.cancelPending()
    }
    this.generation = gen

    const snap = this.measure()
    this.snapshot = snap
    this.shortTerm.contextBudget = snap
    if (!snap.over_budget) return

    this.pendingEventId = this.inbox.push(
      {
        participant_id: 'system',
        source: 'context_budget',
        content: tr('memory.budget.notice', {
          authored: snap.model_authored_tokens,
          window: snap.window_tokens,
          percent: (snap.ratio * 100).toFixed(1),
          model_pins: snap.model_pin_tokens,
          thinking: snap.thinking_tokens,
          threshold: (snap.threshold * 100).toFixed(1),
        }),
        timestamp: new Date().toISOString(),
      },
      { wake: false },
    )
    log.debug(
      `Context budget reminder: model-authored ~${snap.model_authored_tokens} tokens ` +
        `(${(snap.ratio * 100).toFixed(1)}% > ${(snap.threshold * 100).toFixed(0)}% of ${snap.window_tokens})`,
    )
  }

  private measure(): ContextBudgetSnapshot {
    let modelPins = 0
    for (const item of this.shortTerm.listPinned()) {
      if (item.system_managed) continue
      // The shared estimator counts a CJK character as a token; characters / 4
      // understated Chinese pins about fourfold and hid real overruns.
      modelPins += estimateTextTokens(item.content)
    }
    const thinkingTokens = this.promptBuilder.thinkingTokens()
    const windowTokens = this.shortTerm.maxTokens
    const authored = modelPins + thinkingTokens
    const ratio = windowTokens > 0 ? authored / windowTokens : 0
    return {
      window_tokens: windowTokens,
      model_pin_tokens: modelPins,
      thinking_tokens: thinkingTokens,
      model_authored_tokens: authored,
      ratio: Number(ratio.toFixed(4)),
      threshold: this.threshold,
      over_budget: ratio >= this.threshold,
    }
  }

  private cancelPending(): void {
    if (this.pendingEventId !== null) {
      this.inbox.cancel(this.pendingEventId)
      this.pendingEventId = null
    }
  }
}
