import type { WireMessage } from '@coworker/contracts'
import { tr } from '@coworker/i18n'
import { getLogger } from '../logger.js'
import { estimateTextTokens } from './tokenUtils.js'

const log = getLogger('core.memoryTree')

export type TokenCountSource = 'estimated' | 'exact'

export interface SummaryResult {
  content: string
  contentOutputTokens?: number
  /** Provider usage of the summary call, for compression accounting. */
  usage?: Record<string, number>
}

export type SummaryLike = string | SummaryResult
export type SummarizeFn = (text: string, contextHint: string) => Promise<SummaryLike>
export type MessageSummarizeFn = (
  messages: WireMessage[],
  contextHint: string,
) => Promise<SummaryLike>

export interface SummarizeOutcome {
  summary: string
  tokenEstimate: number
  tokenCountSource: TokenCountSource
}

export interface MemoryTreeNode {
  id?: string
  level: number
  summary: string
  t_start: string
  t_end: string
  msg_count: number
  token_estimate: number
  token_count_source: TokenCountSource
  raw_available: boolean
  children: MemoryTreeNode[]
}

export const DEFAULT_REACH_DEPTH = 2
export const HEADER_TOKENS = 12
export const SUMMARY_CHARS_PER_TOKEN = 6
export const LEAF_BUDGET_FLOOR = 400
export const SUMMARY_BUDGET_RETRIES = 3
export const SUMMARY_BUDGET_TOLERANCE = 0.1

export function extractContentOutputTokens(usage?: Record<string, number> | null): number {
  if (!usage) return 0
  const output = Number(usage['output_tokens'] ?? 0)
  const reasoning = Number(usage['reasoning_tokens'] ?? 0)
  if (!Number.isFinite(output)) return 0
  const cleanReasoning = Number.isFinite(reasoning) ? Math.trunc(reasoning) : 0
  return Math.max(0, Math.trunc(output) - cleanReasoning)
}

export function summaryTextTokensAndSource(result: SummaryLike): {
  text: string
  tokens: number
  source: TokenCountSource
} {
  if (typeof result === 'string') {
    return { text: result, tokens: estimateTextTokens(result), source: 'estimated' }
  }
  const text = result.content ?? ''
  const exact =
    typeof result.contentOutputTokens === 'number' && Number.isFinite(result.contentOutputTokens)
      ? Math.trunc(result.contentOutputTokens)
      : 0
  if (exact > 0) {
    return { text, tokens: exact, source: 'exact' }
  }
  return { text, tokens: estimateTextTokens(text), source: 'estimated' }
}

export function cloneMemoryTreeNode(node: MemoryTreeNode): MemoryTreeNode {
  return {
    ...(node.id !== undefined ? { id: node.id } : {}),
    level: node.level,
    summary: node.summary,
    t_start: node.t_start,
    t_end: node.t_end,
    msg_count: node.msg_count,
    token_estimate: node.token_estimate,
    token_count_source: node.token_count_source,
    raw_available: node.raw_available,
    children: node.children.map((c) => cloneMemoryTreeNode(c)),
  }
}

export function normalizeMemoryTreeNode(raw: Record<string, unknown>): MemoryTreeNode {
  const summary = typeof raw['summary'] === 'string' ? raw['summary'] : ''
  const tStartRaw = raw['t_start'] ?? raw['span_start'] ?? ''
  const tEndRaw = raw['t_end'] ?? raw['span_end'] ?? tStartRaw
  const t_start = typeof tStartRaw === 'string' ? tStartRaw : String(tStartRaw ?? '')
  const t_end = typeof tEndRaw === 'string' ? tEndRaw : String(tEndRaw ?? '')
  const rawLevel = Number(raw['level'] ?? 0)
  const level = Number.isFinite(rawLevel) ? Math.max(0, Math.trunc(rawLevel)) : 0
  const rawMsgCount = Number(raw['msg_count'] ?? 0)
  const msg_count = Number.isFinite(rawMsgCount) ? Math.max(0, Math.trunc(rawMsgCount)) : 0
  const rawTokenEst = Number(raw['token_estimate'] ?? 0)
  const hasExplicitTokens = Number.isFinite(rawTokenEst) && rawTokenEst > 0
  const token_estimate = hasExplicitTokens ? Math.trunc(rawTokenEst) : estimateTextTokens(summary)
  const token_count_source: TokenCountSource =
    hasExplicitTokens && raw['token_count_source'] === 'exact' ? 'exact' : 'estimated'
  const raw_available =
    typeof raw['raw_available'] === 'boolean'
      ? raw['raw_available']
      : typeof raw['raw_available'] === 'number'
        ? raw['raw_available'] !== 0
        : true
  const rawChildren = Array.isArray(raw['children']) ? raw['children'] : []
  const children: MemoryTreeNode[] = []
  for (const c of rawChildren) {
    if (c && typeof c === 'object' && !Array.isArray(c)) {
      children.push(normalizeMemoryTreeNode(c as Record<string, unknown>))
    }
  }
  const id = typeof raw['id'] === 'string' && raw['id'] ? raw['id'] : undefined
  return {
    ...(id !== undefined ? { id } : {}),
    level,
    summary,
    t_start,
    t_end,
    msg_count,
    token_estimate,
    token_count_source,
    raw_available,
    children,
  }
}

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

export function formatSpanLabel(tStart: string, tEnd: string): string {
  const s = new Date(tStart)
  const e = new Date(tEnd)
  if (Number.isNaN(s.getTime()) || Number.isNaN(e.getTime())) {
    return `${tStart}–${tEnd}`
  }
  const sameDay =
    s.getFullYear() === e.getFullYear() &&
    s.getMonth() === e.getMonth() &&
    s.getDate() === e.getDate()
  const sPrefix = `${pad2(s.getMonth() + 1)}-${pad2(s.getDate())} ${pad2(s.getHours())}:${pad2(s.getMinutes())}`
  if (sameDay) {
    return `${sPrefix}–${pad2(e.getHours())}:${pad2(e.getMinutes())}`
  }
  return `${sPrefix}–${pad2(e.getMonth() + 1)}-${pad2(e.getDate())} ${pad2(e.getHours())}:${pad2(e.getMinutes())}`
}

function parseTsEnvelope(sources: MemoryTreeNode[]): { t_start: string; t_end: string } {
  let minIso = sources[0]?.t_start ?? new Date().toISOString()
  let minMs = Date.parse(minIso)
  let maxIso = sources[0]?.t_end ?? minIso
  let maxMs = Date.parse(maxIso)

  for (const s of sources) {
    for (const candidate of [s.t_start, s.t_end]) {
      const ms = Date.parse(candidate)
      if (!Number.isFinite(ms)) continue
      if (!Number.isFinite(minMs) || ms < minMs) {
        minMs = ms
        minIso = candidate
      }
      if (!Number.isFinite(maxMs) || ms > maxMs) {
        maxMs = ms
        maxIso = candidate
      }
    }
  }
  return { t_start: minIso, t_end: maxIso }
}

/**
 * Multi-resolution Fibonacci-quota memory block tree, ported from
 * `src/coworker/memory/memory_tree.py`.
 */
export class MemoryBlockTree {
  nodes: MemoryTreeNode[] = []
  private _spineCapTokens: number
  private _leafBudgetOverride: number | null
  private _leafBudget: number
  private readonly _reachDepth: number
  private readonly _summaryBudgetRetries: number
  private readonly _summaryBudgetTolerance: number

  constructor(
    options: {
      spineCapTokens?: number
      leafBudgetTokens?: number | null
      reachDepth?: number
      summaryBudgetRetries?: number
      summaryBudgetTolerance?: number
    } = {},
  ) {
    this._spineCapTokens = options.spineCapTokens ?? 32_000
    this._leafBudgetOverride =
      options.leafBudgetTokens !== undefined ? options.leafBudgetTokens : null
    this._leafBudget =
      this._leafBudgetOverride !== null
        ? this._leafBudgetOverride
        : MemoryBlockTree.deriveLeafBudget(this._spineCapTokens)
    this._reachDepth = Math.max(1, options.reachDepth ?? DEFAULT_REACH_DEPTH)
    this._summaryBudgetRetries = Math.max(
      0,
      Math.trunc(options.summaryBudgetRetries ?? SUMMARY_BUDGET_RETRIES),
    )
    const tol = options.summaryBudgetTolerance ?? SUMMARY_BUDGET_TOLERANCE
    if (tol < 0 || tol >= 1) {
      throw new Error('summaryBudgetTolerance must be in [0, 1)')
    }
    this._summaryBudgetTolerance = tol
  }

  static fib(k: number): number {
    if (k <= 2) return 1
    let a = 1
    let b = 1
    for (let i = 0; i < k - 2; i += 1) {
      const next = a + b
      a = b
      b = next
    }
    return b
  }

  static deriveLeafBudget(spineCapTokens: number): number {
    const peak = (k: number): number =>
      Math.floor(spineCapTokens / (MemoryBlockTree.fib(k + 3) - 1)) - HEADER_TOKENS
    let k = 1
    while (peak(k + 1) >= LEAF_BUDGET_FLOOR) {
      k += 1
    }
    return Math.max(1, peak(k))
  }

  static summaryTargetTokens(budget: number): number {
    return Math.max(8, Math.floor(budget * 0.8))
  }

  get summaryBudgetRetries(): number {
    return this._summaryBudgetRetries
  }

  /** Accepted overshoot of a node budget before a summary is retried. */
  get summaryBudgetTolerance(): number {
    return this._summaryBudgetTolerance
  }

  /** How many levels a merge reaches down for finer material. */
  get reachDepth(): number {
    return this._reachDepth
  }

  nodeBudget(): number {
    return this._leafBudget
  }

  budgetLimit(budget: number): number {
    return Math.round(budget * (1 + this._summaryBudgetTolerance))
  }

  levelAllowance(level: number, topLevel: number): number {
    return MemoryBlockTree.fib(topLevel - level + 1)
  }

  levelCap(): number {
    const perNode = this._leafBudget + HEADER_TOKENS
    const mMax = Math.max(2, Math.floor(this._spineCapTokens / Math.max(1, perNode)))
    let k = 1
    while (MemoryBlockTree.fib(k + 1 + 3) - 1 <= mMax) {
      k += 1
    }
    return k
  }

  nextCarry(levels: number[], topLevel: number): number | null {
    const counts = new Map<number, number>()
    for (const lv of levels) {
      counts.set(lv, (counts.get(lv) ?? 0) + 1)
    }
    const sorted = Array.from(counts.keys()).sort((a, b) => a - b)
    for (const level of sorted) {
      if ((counts.get(level) ?? 0) > this.levelAllowance(level, topLevel)) {
        return levels.indexOf(level)
      }
    }
    return null
  }

  private descendSummaries(node: MemoryTreeNode, levels: number): string[] {
    if (levels <= 0 || node.children.length === 0) {
      return [node.summary]
    }
    const out: string[] = []
    for (const c of node.children) {
      out.push(...this.descendSummaries(c, levels - 1))
    }
    return out
  }

  private prune(node: MemoryTreeNode, depth: number): MemoryTreeNode {
    if (depth <= 0 || node.children.length === 0) {
      return { ...cloneMemoryTreeNode(node), children: [] }
    }
    return {
      ...cloneMemoryTreeNode(node),
      children: node.children.map((c) => this.prune(c, depth - 1)),
    }
  }

  static clampSummary(summary: string, budgetTokens: number): string {
    const cap = budgetTokens * SUMMARY_CHARS_PER_TOKEN
    return summary.length <= cap ? summary : summary.slice(0, cap) + tr('memory.tree.truncated')
  }

  static clampSummaryToEstimate(summary: string, budgetTokens: number): string {
    const clamped = MemoryBlockTree.clampSummary(summary, budgetTokens)
    if (estimateTextTokens(clamped) <= budgetTokens) {
      return clamped
    }
    const suffix = tr('memory.tree.truncated')
    const suffixTokens = estimateTextTokens(suffix)
    if (suffixTokens >= budgetTokens) {
      let lo = 0
      let hi = clamped.length
      while (lo < hi) {
        const mid = Math.floor((lo + hi + 1) / 2)
        if (estimateTextTokens(clamped.slice(0, mid)) <= budgetTokens) {
          lo = mid
        } else {
          hi = mid - 1
        }
      }
      return clamped.slice(0, lo)
    }
    const target = Math.max(1, budgetTokens - suffixTokens)
    let lo = 0
    let hi = clamped.length
    while (lo < hi) {
      const mid = Math.floor((lo + hi + 1) / 2)
      if (estimateTextTokens(clamped.slice(0, mid)) <= target) {
        lo = mid
      } else {
        hi = mid - 1
      }
    }
    return clamped.slice(0, lo) + suffix
  }

  async summarizeWithBudget(
    text: string,
    hint: string,
    budget: number,
    summarize: SummarizeFn,
  ): Promise<{ summary: string; tokenEstimate: number; tokenCountSource: TokenCountSource }> {
    let prompt = hint
    let last = ''
    let lastTokens = 0
    let lastSource: TokenCountSource = 'estimated'
    const limit = this.budgetLimit(budget)

    for (let attempt = 0; attempt < 1 + this._summaryBudgetRetries; attempt += 1) {
      const res = await summarize(text, prompt)
      const parsed = summaryTextTokensAndSource(res)
      last = parsed.text
      lastTokens = parsed.tokens
      lastSource = parsed.source
      if (last.trim().length > 0 && lastTokens <= limit) {
        return { summary: last, tokenEstimate: lastTokens, tokenCountSource: lastSource }
      }
      if (!last.trim()) {
        prompt = tr('memory.retry_empty', {
          context: hint,
          target: MemoryBlockTree.summaryTargetTokens(budget),
          budget,
        })
        continue
      }
      prompt = tr('memory.retry_over', {
        context: hint,
        last_tokens: lastTokens,
        budget,
        target: MemoryBlockTree.summaryTargetTokens(budget),
      })
    }

    log.warn(
      `Memory tree summary remained over budget after retries: ${lastTokens}>${budget} tokens`,
    )

    if (!last.trim()) {
      const fallback = tr('memory.tree.empty_fallback')
      return {
        summary: fallback,
        tokenEstimate: estimateTextTokens(fallback),
        tokenCountSource: 'estimated',
      }
    }
    const clamped = MemoryBlockTree.clampSummaryToEstimate(last, limit)
    if (clamped !== last) {
      return {
        summary: clamped,
        tokenEstimate: estimateTextTokens(clamped),
        tokenCountSource: 'estimated',
      }
    }
    return { summary: clamped, tokenEstimate: lastTokens, tokenCountSource: lastSource }
  }

  /** Retry instruction after a summary came back empty or over budget. */
  private budgetRetryHint(
    context: string,
    lastTokens: number,
    budget: number,
    empty: boolean,
  ): string {
    if (empty) {
      return tr('memory.retry_empty', {
        context,
        target: MemoryBlockTree.summaryTargetTokens(budget),
        budget,
      })
    }
    return tr('memory.retry_over', {
      context,
      last_tokens: lastTokens,
      budget,
      target: MemoryBlockTree.summaryTargetTokens(budget),
    })
  }

  /**
   * Summarizes raw messages into one node-sized summary, retrying with a
   * corrective hint while the result is empty or over budget
   * (`short_term.py:_summarize_messages_to_tree_budget`).
   *
   * Unlike the text variant, a summary that is still over budget after the last
   * retry is returned unchanged: `promoteLeaf` clamps it when it enters the tree.
   */
  async summarizeMessagesWithBudget(
    messages: WireMessage[],
    contextHint: string,
    budget: number,
    summarize: MessageSummarizeFn,
    onSummary?: (result: SummaryLike) => void,
  ): Promise<SummarizeOutcome> {
    const limit = this.budgetLimit(budget)
    let prompt = tr('memory.leaf_hint', {
      context: contextHint,
      target: MemoryBlockTree.summaryTargetTokens(budget),
      budget,
    })
    let last = ''
    let lastTokens = 0
    let lastSource: TokenCountSource = 'estimated'

    for (let attempt = 0; attempt < 1 + this._summaryBudgetRetries; attempt += 1) {
      const result = await summarize(messages, prompt)
      onSummary?.(result)
      const parsed = summaryTextTokensAndSource(result)
      last = parsed.text
      lastTokens = parsed.tokens
      lastSource = parsed.source
      if (last.trim().length > 0 && lastTokens <= limit) {
        return { summary: last, tokenEstimate: lastTokens, tokenCountSource: lastSource }
      }
      prompt = this.budgetRetryHint(contextHint, lastTokens, budget, !last.trim())
    }

    log.warn(
      `Memory tree leaf summary remained over budget after retries: ${lastTokens}>${budget} tokens`,
    )

    if (!last.trim()) {
      const fallback = tr('memory.empty_messages')
      return {
        summary: fallback,
        tokenEstimate: estimateTextTokens(fallback),
        tokenCountSource: 'estimated',
      }
    }
    return { summary: last, tokenEstimate: lastTokens, tokenCountSource: lastSource }
  }

  private clampNodeSummaryToBudget(node: MemoryTreeNode): MemoryTreeNode {
    const budget = this.nodeBudget()
    const limit = this.budgetLimit(budget)
    if (budget < 8 || node.token_estimate <= limit) {
      return node
    }
    const summary = MemoryBlockTree.clampSummaryToEstimate(node.summary, limit)
    return {
      ...node,
      summary,
      token_estimate: estimateTextTokens(summary),
      token_count_source: 'estimated',
    }
  }

  private async summarizeSpan(
    sources: MemoryTreeNode[],
    level: number,
    summarize: SummarizeFn,
  ): Promise<MemoryTreeNode> {
    const budget = this.nodeBudget()
    const target = MemoryBlockTree.summaryTargetTokens(budget)
    const { t_start, t_end } = parseTsEnvelope(sources)
    const msg_count = sources.reduce((sum, s) => sum + s.msg_count, 0)
    const span = tr('memory.tree.span', { start: t_start, end: t_end })
    const reach = this._reachDepth - 1
    const inputs: string[] = []
    for (const s of sources) {
      inputs.push(...this.descendSummaries(s, reach))
    }
    const combined = inputs
      .map((text, idx) => tr('memory.tree.summary_piece', { index: idx + 1, text }))
      .join('\n\n')
    const hint = tr('memory.tree.merge_hint', { span, target, budget })
    const { summary, tokenEstimate, tokenCountSource } = await this.summarizeWithBudget(
      combined,
      hint,
      budget,
      summarize,
    )
    return {
      level,
      summary,
      t_start,
      t_end,
      msg_count,
      token_estimate: tokenEstimate,
      token_count_source: tokenCountSource,
      raw_available: sources.every((s) => s.raw_available),
      children: sources.map((s) => this.prune(s, reach)),
    }
  }

  async promoteLeaf(node: MemoryTreeNode, summarize: SummarizeFn): Promise<void> {
    const normalized = this.clampNodeSummaryToBudget(
      normalizeMemoryTreeNode(node as unknown as Record<string, unknown>),
    )
    this.nodes.push(normalized)
    await this.fibCarry(summarize)
  }

  private async fibCarry(summarize: SummarizeFn): Promise<void> {
    const K = this.levelCap()
    let guard = 0
    while (this.nodes.length >= 2) {
      const idx = this.nextCarry(
        this.nodes.map((n) => n.level),
        K,
      )
      if (idx === null) break
      const a = this.nodes[idx]!
      const b = this.nodes[idx + 1]!
      const merged = await this.summarizeSpan([a, b], Math.max(a.level, b.level) + 1, summarize)
      if (merged.level > K) {
        merged.level = K
      }
      this.nodes.splice(idx, 2, merged)
      guard += 1
      if (guard > 4096) {
        log.error('MemoryBlockTree._fib_carry exceeded guard, stopping')
        break
      }
    }
  }

  planPartition(nLeaves: number): Array<[level: number, lo: number, hi: number]> {
    const K = this.levelCap()
    const plan: Array<[number, number, number]> = []
    for (let idx = 0; idx < nLeaves; idx += 1) {
      plan.push([0, idx, idx])
      let guard = 0
      while (plan.length >= 2) {
        const carryIdx = this.nextCarry(
          plan.map((p) => p[0]),
          K,
        )
        if (carryIdx === null) break
        const a = plan[carryIdx]!
        const b = plan[carryIdx + 1]!
        plan.splice(carryIdx, 2, [Math.min(Math.max(a[0], b[0]) + 1, K), a[1], b[2]])
        guard += 1
        if (guard > 4096) break
      }
    }
    return plan
  }

  async buildBalanced(
    leaves: MemoryTreeNode[],
    summarize: SummarizeFn,
    concurrency = 5,
  ): Promise<void> {
    const clamped = leaves.map((n) =>
      this.clampNodeSummaryToBudget(
        normalizeMemoryTreeNode(n as unknown as Record<string, unknown>),
      ),
    )
    if (clamped.length < 2) {
      this.nodes = clamped
      return
    }
    const plan = this.planPartition(clamped.length)
    const limit = Math.max(1, Math.trunc(concurrency))
    const results = new Array<MemoryTreeNode>(plan.length)
    let cursor = 0

    const worker = async (): Promise<void> => {
      while (true) {
        const idx = cursor
        cursor += 1
        if (idx >= plan.length) return
        const [level, lo, hi] = plan[idx]!
        const group = clamped.slice(lo, hi + 1)
        if (group.length === 1) {
          results[idx] = group[0]!
        } else {
          results[idx] = await this.summarizeSpan(group, level, summarize)
        }
      }
    }

    const workers = Array.from({ length: Math.min(limit, plan.length) }, () => worker())
    await Promise.all(workers)
    this.nodes = results
  }

  spineTokens(): number {
    return this.nodes.reduce((sum, n) => sum + n.token_estimate + HEADER_TOKENS, 0)
  }

  render(): WireMessage[] {
    return this.nodes.map((n) => {
      const flag = n.raw_available ? '' : tr('memory.tree.summary_only')
      const header = tr('memory.tree.header', {
        span: formatSpanLabel(n.t_start, n.t_end),
        count: n.msg_count,
        flag,
      })
      return {
        role: 'system',
        content: `${header}\n${n.summary}`,
      }
    })
  }

  setBudget(spineCapTokens?: number | null, leafBudgetTokens?: number | null): void {
    if (spineCapTokens !== undefined && spineCapTokens !== null) {
      this._spineCapTokens = spineCapTokens
    }
    if (leafBudgetTokens !== undefined) {
      this._leafBudgetOverride = leafBudgetTokens
    }
    this._leafBudget =
      this._leafBudgetOverride !== null
        ? this._leafBudgetOverride
        : MemoryBlockTree.deriveLeafBudget(this._spineCapTokens)
  }

  private async resummarizeNodeToBudget(
    node: MemoryTreeNode,
    summarize: SummarizeFn,
  ): Promise<MemoryTreeNode> {
    const budget = this.nodeBudget()
    const target = MemoryBlockTree.summaryTargetTokens(budget)
    const inputs = (
      node.children.length > 0 ? this.descendSummaries(node, this._reachDepth) : [node.summary]
    ).filter((t) => t.trim().length > 0)
    if (inputs.length === 0) {
      const summary = tr('memory.tree.empty_fallback')
      return {
        ...cloneMemoryTreeNode(node),
        summary,
        token_estimate: estimateTextTokens(summary),
        token_count_source: 'estimated',
      }
    }
    const combined = inputs
      .map((text, idx) => tr('memory.tree.memory_piece', { index: idx + 1, text }))
      .join('\n\n')
    const hint = tr('memory.tree.resummarize_hint', { target, budget })
    const { summary, tokenEstimate, tokenCountSource } = await this.summarizeWithBudget(
      combined,
      hint,
      budget,
      summarize,
    )
    return {
      ...cloneMemoryTreeNode(node),
      summary,
      token_estimate: tokenEstimate,
      token_count_source: tokenCountSource,
    }
  }

  needsRebalance(): boolean {
    if (this.spineTokens() > this._spineCapTokens) return true
    const limit = this.budgetLimit(this.nodeBudget())
    for (const n of this.nodes) {
      if (!n.summary.trim()) return true
      if (n.token_estimate > limit) return true
    }
    const K = this.levelCap()
    if (this.nodes.length < 2) {
      return this.nodes.some((n) => n.level > K)
    }
    const levels = this.nodes.map((n) => Math.min(n.level, K))
    for (let i = 0; i < levels.length; i += 1) {
      if (levels[i] !== this.nodes[i]!.level) return true
    }
    return this.nextCarry(levels, K) !== null
  }

  async rebalanceForBudget(
    summarize: SummarizeFn,
    options: { spineCapTokens?: number | null; leafBudgetTokens?: number | null } = {},
  ): Promise<boolean> {
    const snapshotSig = () =>
      JSON.stringify([
        this._spineCapTokens,
        this._leafBudgetOverride,
        this._leafBudget,
        this.nodes.map((n) => [
          n.level,
          n.msg_count,
          n.t_start,
          n.t_end,
          n.token_estimate,
          n.summary,
        ]),
      ])
    const beforeSig = snapshotSig()
    this.setBudget(options.spineCapTokens, options.leafBudgetTokens)

    const K = this.levelCap()
    for (const n of this.nodes) {
      if (n.level > K) n.level = K
    }
    await this.fibCarry(summarize)
    const limit = this.budgetLimit(this.nodeBudget())
    for (let i = 0; i < this.nodes.length; i += 1) {
      const n = this.nodes[i]!
      if (n.token_estimate > limit || !n.summary.trim()) {
        this.nodes[i] = await this.resummarizeNodeToBudget(n, summarize)
      }
    }
    return snapshotSig() !== beforeSig
  }

  reset(): void {
    this.nodes = []
  }

  cloneEmpty(): MemoryBlockTree {
    return new MemoryBlockTree({
      spineCapTokens: this._spineCapTokens,
      leafBudgetTokens: this._leafBudgetOverride,
      reachDepth: this._reachDepth,
      summaryBudgetRetries: this._summaryBudgetRetries,
      summaryBudgetTolerance: this._summaryBudgetTolerance,
    })
  }

  serialize(): { nodes: MemoryTreeNode[] } {
    return {
      nodes: this.nodes.map((n) => cloneMemoryTreeNode(n)),
    }
  }

  load(data: { nodes?: unknown[] }): void {
    const rawNodes = Array.isArray(data?.nodes) ? data.nodes : []
    this.nodes = rawNodes
      .filter((n): n is Record<string, unknown> =>
        Boolean(n && typeof n === 'object' && !Array.isArray(n)),
      )
      .map((n) => normalizeMemoryTreeNode(n))
  }
}
