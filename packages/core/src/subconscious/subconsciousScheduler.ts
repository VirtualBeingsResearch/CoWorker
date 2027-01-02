import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import type { MemoryRecord, WireMessage } from '@coworker/contracts'
import { findDuplicateClusters, type DuplicateCluster, type MemoryAccess } from '@coworker/memory'
import { tr } from '@coworker/i18n'
import type { MarkdownAsset, MarkdownAssetLoader } from '../runtime/assets.js'
import type { Brain } from '../brain.js'
import type { Bubble, BubbleStore } from '../bubble/bubble.js'
import {
  BubbleMiniLoop,
  bubbleBaseIntercepts,
  type BubbleShortTermOptions,
} from '../bubble/bubbleLoop.js'
import type { InboxWatcher } from '../runtime/inboxWatcher.js'
import type { InteractionLogger } from '../context/interactionLog.js'
import { getLogger } from '../logger.js'
import { SubconsciousModeLoader, type SubconsciousMode } from './subconsciousMode.js'
import type { PrefixSession } from '../context/prefixSession.js'
import type { SystemPromptBuilder } from '../context/systemPrompt.js'
import type { TaskStore } from '../runtime/taskStore.js'
import type { ToolScopeRegistry } from '../tools/registry.js'
import type { ToolRegistry } from '../tools/registry.js'
import type { UsageStatsStore } from '../runtime/usageStats.js'

const MODE_RELOAD_INTERVAL_SECONDS = 60

const log = getLogger('core.subconsciousScheduler')

export function subconsciousExtraIntercepts(): Record<string, string> {
  return {
    switch_model: tr('subconscious.intercept_switch_model'),
    communicate: tr('subconscious.intercept_communicate'),
    list_connections: tr('subconscious.intercept_connections'),
    set_alarm: tr('subconscious.intercept_set_alarm'),
    cancel_alarm: tr('subconscious.intercept_cancel_alarm'),
    list_alarms: tr('subconscious.intercept_list_alarms'),
    bubble_spawn: tr('subconscious.intercept_spawn'),
    bubble_cancel: tr('subconscious.intercept_bubbles'),
    bubble_check: tr('subconscious.intercept_bubbles'),
    bubble_inspect: tr('subconscious.intercept_bubbles'),
    bubble_wait: tr('subconscious.intercept_bubbles'),
    bubble_control: tr('subconscious.intercept_bubbles'),
    sprite: tr('subconscious.intercept_sprites'),
    write_file: tr('subconscious.intercept_write'),
    execute_code: tr('subconscious.intercept_code'),
    kill_code_job: tr('subconscious.intercept_jobs'),
  }
}

function modeHash(mode: SubconsciousMode): string {
  const parts = [
    mode.body,
    String(mode.trigger),
    String(mode.context_builder),
    String(mode.enabled),
    String(mode.every_n_cycles),
    String(mode.every_seconds),
    String(mode.every_n_tool_calls),
    String(mode.pre_compress),
    String(mode.every_n_compressions),
    String(mode.pre_compress_context),
    String(mode.cold_floor_seconds),
    String(mode.use_threshold),
    String(mode.min_interval_seconds),
    String(mode.max_cycles),
    mode.allow_communicate.join(','),
    String(mode.grants_task_store),
    String(mode.inject_skill_anomalies),
    String(mode.inject_telemetry),
    String(mode.purpose),
    String(mode.retire_after),
    String(mode.protected),
  ].join('|')
  return createHash('md5').update(parts, 'utf8').digest('hex').slice(0, 12)
}

function formatDateMinute(wallSeconds: number): string {
  const d = new Date(wallSeconds * 1000)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/**
 * Silent subconscious execution loop: writes `<logsDir>/subconscious/bubbles/<id>_<mode>.jsonl`
 * and merges silently without pushing into main `InboxWatcher`.
 */
export class SubconsciousMiniLoop extends BubbleMiniLoop {
  private readonly modeName: string
  private readonly identityBody: string
  private readonly modeIntercepts: Record<string, string>

  constructor(
    options: ConstructorParameters<typeof BubbleMiniLoop>[0] & {
      mode: string
      identityBody: string
      intercepts: Record<string, string>
    },
  ) {
    super(options)
    this.modeName = options.mode
    this.identityBody = options.identityBody
    this.modeIntercepts = options.intercepts
  }

  protected override toolIntercepts(): Record<string, string> {
    // A mode's `extra_intercepts` replaces the optional defaults, but sprite
    // mutation tools stay sealed for every subconscious mode.
    const spriteIntercepts: Record<string, string> = {
      bubble_promote: tr('subconscious.intercept_sprites'),
      sprite_create: tr('subconscious.intercept_sprites'),
      sprite_list: tr('subconscious.intercept_sprites'),
      sprite_archive: tr('subconscious.intercept_sprites'),
      sprite_unarchive: tr('subconscious.intercept_sprites'),
      sprite_authorize: tr('subconscious.intercept_sprites'),
    }
    const base = { ...bubbleBaseIntercepts(), ...spriteIntercepts, ...this.modeIntercepts }
    const reminder = tr('subconscious.identity_reminder', {
      id: this.bubble.id,
      mode: this.modeName,
    })
    const out: Record<string, string> = {}
    for (const [k, reason] of Object.entries(base)) {
      out[k] = `${reason}${reminder}`
    }
    return out
  }

  protected override logFilename(bubble: Bubble): string {
    return `${bubble.id}_${this.modeName}.jsonl`
  }

  protected override buildIdentityContent(bubble: Bubble): string {
    return this.identityBody
      .replaceAll('{bubble_id}', bubble.id)
      .replaceAll('{goal}', bubble.goal)
      .replaceAll('{max_cycles}', String(bubble.max_cycles))
  }

  protected override async autoMerge(): Promise<void> {
    this.store.markDone(this.bubble)
  }
}

export interface SubconsciousSchedulerOptions {
  bubbleStore: BubbleStore
  brain: Brain
  toolRegistry: ToolRegistry
  promptBuilder: SystemPromptBuilder
  inbox: InboxWatcher
  logsDir: string
  interactionLog?: InteractionLogger | null
  statePath?: string | null
  taskStore?: TaskStore | null
  palaces?: MarkdownAssetLoader | null
  memory?: MemoryAccess | null
  modeLoader?: SubconsciousModeLoader | null
  skillsDir?: string | null
  thinking?: boolean
  summarizeBeforeCompress?: boolean
  maxCycles?: number
  workspaceRoot?: string
  usageStats?: UsageStatsStore | null
  /** Tool-scope registry a mode bubble's scope binds through. */
  toolScopes?: ToolScopeRegistry | null
  /** Longest image edge for the `visual_analyze` a mode bubble rebuilds on its brain. */
  imageMaxDimension?: number
  /** Hard timeout of the mode bubbles' code jobs, as for the bubbles `bubble_spawn` starts. */
  codeHardTimeoutMs?: number
  /** Short-term memory budget inherited by this scheduler's mode bubbles. */
  shortTermOptions?: BubbleShortTermOptions
  /** Inline character budget for one mode-bubble tool result; `<= 0` disables folding. */
  toolResultFoldChars?: number
  /** Owning scope's `PrefixSession` so non-`fresh_start` (`full`) mode bubbles CoW-inherit parent's KV cache epoch. */
  prefixSession?: PrefixSession | null
  /** Optional bounded barrier awaiting in-flight plugin host mutations before each turn. */
  waitForPluginSettled?: (options?: { signal?: AbortSignal; timeoutMs?: number }) => Promise<void>
}

/**
 * Mode-driven SubconsciousScheduler mirroring `src/coworker/agent/subconscious.py`.
 */
export class SubconsciousScheduler {
  private readonly bubbleStore: BubbleStore
  private readonly brain: Brain
  private readonly tools: ToolRegistry
  private readonly promptBuilder: SystemPromptBuilder
  private readonly inbox: InboxWatcher
  private readonly logsDir: string
  private readonly ilog: InteractionLogger | null
  private readonly statePath: string | null
  private readonly taskStore: TaskStore | null
  private readonly palaces: MarkdownAssetLoader | null
  private readonly memory: MemoryAccess | null
  private readonly modeLoader: SubconsciousModeLoader
  private readonly skillsDir: string | null
  private readonly workspaceRoot?: string
  private readonly usageStats: UsageStatsStore | null
  private readonly toolScopes: ToolScopeRegistry | null
  private readonly imageMaxDimension?: number
  private readonly codeHardTimeoutMs: number | undefined
  private readonly shortTermOptions: BubbleShortTermOptions
  private readonly toolResultFoldChars: number | undefined
  private readonly prefixSession: PrefixSession | null
  private readonly waitForPluginSettledFn:
    ((options?: { signal?: AbortSignal; timeoutMs?: number }) => Promise<void>) | undefined

  private thinking: boolean
  private summarizeBeforeCompress: boolean
  private defaultMaxCycles: number

  private readonly lastCycle = new Map<string, number>()
  private readonly lastTime = new Map<string, number>()
  private readonly lastToolCalls = new Map<string, number>()
  private readonly lastPreCompressCount = new Map<string, number>()
  private readonly activeByMode = new Map<string, string | null>()
  private compressionCount = 0

  private readonly modeRunCount = new Map<string, number>()
  private readonly modeLastRunWall = new Map<string, number>()
  private readonly modeRecentResults = new Map<string, string[]>()
  private readonly modeContentHash = new Map<string, string>()
  private readonly modeLastChangedWall = new Map<string, number>()

  private totalToolCalls = 0
  private gardenIndex = 0
  /** When the incremental global dedup garden last screened memory. */
  private lastGlobalGardenTs = 0
  private readonly palaceUseCounts = new Map<string, number>()
  private readonly palaceLastGardenTime = new Map<string, number>()
  private readonly countedBubbleIds = new Set<string>()
  private lastModeReload: number

  constructor(options: SubconsciousSchedulerOptions) {
    this.bubbleStore = options.bubbleStore
    this.brain = options.brain
    this.tools = options.toolRegistry
    this.promptBuilder = options.promptBuilder
    this.prefixSession = options.prefixSession ?? null
    this.waitForPluginSettledFn = options.waitForPluginSettled
    this.inbox = options.inbox
    this.logsDir = options.logsDir
    this.ilog = options.interactionLog ?? null
    this.statePath = options.statePath ?? null
    this.taskStore = options.taskStore ?? null
    this.palaces = options.palaces ?? null
    this.memory = options.memory ?? null
    this.modeLoader = options.modeLoader ?? new SubconsciousModeLoader('/nonexistent')
    this.skillsDir = options.skillsDir ?? null
    this.workspaceRoot = options.workspaceRoot
    this.usageStats = options.usageStats ?? null
    this.toolScopes = options.toolScopes ?? null
    this.imageMaxDimension = options.imageMaxDimension
    this.codeHardTimeoutMs = options.codeHardTimeoutMs
    this.shortTermOptions = options.shortTermOptions ?? {}
    this.toolResultFoldChars = options.toolResultFoldChars
    this.thinking = options.thinking ?? true
    this.summarizeBeforeCompress = options.summarizeBeforeCompress ?? true
    this.defaultMaxCycles = Math.max(1, options.maxCycles ?? 5)

    const nowSec = Date.now() / 1000
    this.lastModeReload = nowSec

    for (const mode of this.modeLoader.listAll()) {
      this.lastCycle.set(mode.name, 0)
      this.lastTime.set(mode.name, nowSec)
      this.lastToolCalls.set(mode.name, 0)
      this.lastPreCompressCount.set(mode.name, 0)
      this.activeByMode.set(mode.name, null)
    }

    this.loadState()

    for (const mode of this.modeLoader.listAll()) {
      if (!this.lastCycle.has(mode.name)) this.lastCycle.set(mode.name, 0)
      if (!this.lastTime.has(mode.name)) this.lastTime.set(mode.name, nowSec)
      if (!this.lastToolCalls.has(mode.name)) this.lastToolCalls.set(mode.name, 0)
      if (!this.lastPreCompressCount.has(mode.name)) this.lastPreCompressCount.set(mode.name, 0)
      if (!this.activeByMode.has(mode.name)) this.activeByMode.set(mode.name, null)
      if (!this.modeContentHash.has(mode.name)) {
        this.modeContentHash.set(mode.name, modeHash(mode))
      }
    }
  }

  updateConfig(patch: {
    thinking?: boolean
    summarizeBeforeCompress?: boolean
    maxCycles?: number
  }): void {
    if (typeof patch.thinking === 'boolean') this.thinking = patch.thinking
    if (typeof patch.summarizeBeforeCompress === 'boolean') {
      this.summarizeBeforeCompress = patch.summarizeBeforeCompress
    }
    if (
      typeof patch.maxCycles === 'number' &&
      Number.isFinite(patch.maxCycles) &&
      patch.maxCycles >= 1
    ) {
      this.defaultMaxCycles = Math.trunc(patch.maxCycles)
    }
  }

  getActiveByMode(): Record<string, string | null> {
    const out: Record<string, string | null> = {}
    for (const [mode, bid] of this.activeByMode.entries()) {
      out[mode] = bid
    }
    return out
  }

  async notifyCycleComplete(
    cycleCount: number,
    shortTermSnapshot: WireMessage[],
    toolCallsThisCycle = 0,
  ): Promise<void> {
    const nowSec = Date.now() / 1000
    this.totalToolCalls += toolCallsThisCycle
    this.maybeReloadModes(nowSec)
    this.tallyPalaceUsage()

    for (const mode of this.modeLoader.listAll()) {
      if (this.hasActiveMode(mode.name)) continue
      if (!this.due(mode, cycleCount, nowSec)) {
        // The garden trigger also covers the global, palace-independent
        // duplicate screen; it is cheap enough to check every cycle.
        if (mode.name === 'garden') await this.runIncrementalDedupGarden(nowSec)
        continue
      }
      await this.dispatch(mode, cycleCount, nowSec, shortTermSnapshot)
    }
    this.saveState()
  }

  async notifyPreCompress(
    compressingSnapshot: WireMessage[],
    fullSnapshot?: WireMessage[] | null,
  ): Promise<void> {
    if (compressingSnapshot.length === 0) {
      log.debug('Subconscious pre-compress skipped: nothing to be compressed yet')
      return
    }
    const nowSec = Date.now() / 1000
    this.maybeReloadModes(nowSec)
    this.compressionCount += 1

    const modes = this.modeLoader
      .listAll()
      .filter((m) => m.pre_compress)
      .sort((a, b) => {
        const aFull = a.pre_compress_context === 'slice' ? 0 : 1
        const bFull = b.pre_compress_context === 'slice' ? 0 : 1
        return aFull - bFull || a.name.localeCompare(b.name)
      })

    for (const mode of modes) {
      if (mode.name === 'summarize' && !this.summarizeBeforeCompress) continue
      if (this.hasActiveMode(mode.name)) {
        log.debug(`Subconscious pre-compress ${mode.name} skipped: already running`)
        continue
      }
      if (!this.preCompressDue(mode)) continue
      const source =
        mode.pre_compress_context === 'slice'
          ? compressingSnapshot
          : (fullSnapshot ?? compressingSnapshot)
      const ctx = this.buildContext(mode, source)
      const goal = mode.name === 'summarize' ? tr('subconscious.pre_compress_goal') : undefined
      const spawned = await this.spawn(mode, ctx, goal)
      if (!spawned) continue
      this.lastPreCompressCount.set(mode.name, this.compressionCount)
    }
    this.saveState()
  }

  private maybeReloadModes(nowSec: number): void {
    if (nowSec - this.lastModeReload < MODE_RELOAD_INTERVAL_SECONDS) return
    this.lastModeReload = nowSec
    const oldEnabled = new Set(this.modeLoader.listAll().map((m) => m.name))
    const oldHashes = new Map(this.modeContentHash)
    this.modeLoader.loadAll()
    const currentModes = this.modeLoader.listAll()
    const newEnabled = new Set(currentModes.map((m) => m.name))

    for (const mode of currentModes) {
      const nextHash = modeHash(mode)
      if (oldHashes.get(mode.name) !== nextHash) {
        this.modeContentHash.set(mode.name, nextHash)
        this.modeLastChangedWall.set(mode.name, nowSec)
        log.info(`Subconscious mode '${mode.name}' changed (content hash updated)`)
      }
    }
    for (const name of newEnabled) {
      if (oldEnabled.has(name)) continue
      if (!this.lastCycle.has(name)) this.lastCycle.set(name, 0)
      if (!this.lastTime.has(name)) this.lastTime.set(name, nowSec)
      if (!this.lastToolCalls.has(name)) this.lastToolCalls.set(name, 0)
      if (!this.lastPreCompressCount.has(name)) this.lastPreCompressCount.set(name, 0)
      if (!this.activeByMode.has(name)) this.activeByMode.set(name, null)
      const loaded = this.modeLoader.get(name)
      if (loaded && !this.modeContentHash.has(name)) {
        this.modeContentHash.set(name, modeHash(loaded))
        this.modeLastChangedWall.set(name, nowSec)
      }
    }
    for (const name of oldEnabled) {
      if (newEnabled.has(name)) continue
      if (this.activeByMode.get(name) === null) {
        this.activeByMode.delete(name)
        this.lastCycle.delete(name)
        this.lastTime.delete(name)
        this.lastToolCalls.delete(name)
        this.lastPreCompressCount.delete(name)
      }
    }
  }

  private due(mode: SubconsciousMode, cycleCount: number, nowSec: number): boolean {
    const name = mode.name
    if (mode.trigger === 'periodic') {
      const n = mode.every_n_cycles
      const s = mode.every_seconds
      const t = mode.every_n_tool_calls
      const lastC = this.lastCycle.get(name) ?? 0
      const lastT = this.lastTime.get(name) ?? nowSec
      const lastTc = this.lastToolCalls.get(name) ?? 0
      return (
        (n > 0 && cycleCount - lastC >= n) ||
        (s > 0 && nowSec - lastT >= s) ||
        (t > 0 && this.totalToolCalls - lastTc >= t)
      )
    }
    if (mode.trigger === 'manual') return false
    if (mode.trigger === 'garden') {
      return this.hasDebtDuePalace(nowSec) || this.hasStalePalace(nowSec)
    }
    const cf = mode.cold_floor_seconds
    if (cf <= 0) return false
    const lastT = this.lastTime.get(name) ?? nowSec - cf - 1
    return nowSec - lastT >= cf
  }

  private preCompressDue(mode: SubconsciousMode): boolean {
    if (!mode.pre_compress || mode.every_n_compressions <= 0) return false
    const lastCount = this.lastPreCompressCount.get(mode.name) ?? 0
    return this.compressionCount - lastCount >= mode.every_n_compressions
  }

  private buildContext(mode: SubconsciousMode, snapshot: WireMessage[]): WireMessage[] {
    const ctx: WireMessage[] = mode.fresh_start ? [] : [...snapshot]
    if (mode.inject_skill_anomalies) {
      const anomaly = this.buildSkillAnomalyMessage()
      if (anomaly) ctx.push(anomaly)
    }
    if (mode.inject_telemetry) {
      ctx.push(this.buildTelemetryMessage())
    }
    return ctx
  }

  private async dispatch(
    mode: SubconsciousMode,
    cycleCount: number,
    nowSec: number,
    snapshot: WireMessage[],
  ): Promise<void> {
    if (mode.context_builder === 'garden') {
      // A global duplicate cluster is cheaper and more urgent than a palace
      // pass; when it finds one, the next due garden cycle tends the palace.
      const global = await this.runIncrementalDedupGarden(nowSec)
      if (!global) await this.spawnGarden(nowSec)
      return
    }
    const ctx = this.buildContext(mode, snapshot)
    await this.spawn(mode, ctx)
    this.lastCycle.set(mode.name, cycleCount)
    this.lastTime.set(mode.name, nowSec)
    this.lastToolCalls.set(mode.name, this.totalToolCalls)
  }

  async spawn(
    mode: SubconsciousMode,
    forkedContext: WireMessage[],
    goalOverride?: string,
    options: { freshStart?: boolean } = {},
  ): Promise<boolean> {
    const goal = goalOverride || mode.goal || this.buildGoal(mode.name)
    const maxCycles = mode.max_cycles || this.defaultMaxCycles
    const result = this.bubbleStore.create({
      goal,
      forkedContext,
      maxCycles,
      provider: this.brain.currentProvider,
      model: this.brain.currentModel,
      mode: mode.name,
    })
    if (typeof result === 'string') {
      log.debug(`Subconscious ${mode.name} skipped: ${result}`)
      return false
    }

    const bubble = result
    bubble.mode = mode.name
    // A fresh-start mode has no parent prefix to cache, so its bubble can hide
    // the intercepted tools instead of only refusing them at execution time.
    const freshStart = options.freshStart ?? mode.fresh_start
    bubble.fresh_start = freshStart
    bubble.context_mode = freshStart ? 'fresh' : 'full'
    bubble.brain = this.brain.cloneForBubble({
      provider: this.brain.currentProvider,
      model: this.brain.currentModel,
      thinking: this.thinking,
    })

    const inheritedPrefixEpoch = !freshStart
      ? (this.prefixSession?.captureInheritedEpoch({
          modelHasVision: bubble.brain.currentModelHasVision,
        }) ?? null)
      : null

    const miniLoop = new SubconsciousMiniLoop({
      mode: mode.name,
      identityBody: mode.body,
      intercepts: this.resolveIntercepts(mode),
      bubble,
      brain: bubble.brain,
      toolRegistry: this.tools,
      systemPrompt: inheritedPrefixEpoch?.system_prompt ?? this.promptBuilder.build(),
      bubbleStore: this.bubbleStore,
      inboxWatcher: this.inbox,
      logsDir: path.join(this.logsDir, 'subconscious'),
      taskStoreOverride: mode.grants_task_store ? this.taskStore : null,
      memory: this.memory,
      workspaceRoot: this.workspaceRoot,
      usageStats: this.usageStats,
      toolScopes: this.toolScopes,
      imageMaxDimension: this.imageMaxDimension,
      codeHardTimeoutMs: this.codeHardTimeoutMs,
      shortTermOptions: this.shortTermOptions,
      toolResultFoldChars: this.toolResultFoldChars,
      allowedCommunicateAddresses:
        mode.allow_communicate.length > 0 ? [...mode.allow_communicate] : undefined,
      promptBuilder: this.promptBuilder,
      initialPrefixEpoch: inheritedPrefixEpoch,
      waitForPluginSettled: this.waitForPluginSettledFn,
    })

    this.activeByMode.set(mode.name, bubble.id)
    bubble.promise = miniLoop.run().finally(() => {
      this.onDone(mode.name, bubble.id)
    })
    this.ilog?.logSubconsciousSpawned(mode.name, bubble.id, goal)
    log.info(`Subconscious ${mode.name} spawned: ${bubble.id}`)
    return true
  }

  private resolveIntercepts(mode: SubconsciousMode): Record<string, string> {
    const builtins = subconsciousExtraIntercepts()
    let out: Record<string, string>
    if (mode.extra_intercepts.length === 0) {
      out = { ...builtins }
    } else {
      out = {}
      for (const name of mode.extra_intercepts) {
        out[name] = builtins[name] ?? tr('subconscious.intercept_default', { name })
      }
    }
    // A mode that opened communicate targets talks through the scoped bubble
    // communicate; the wall itself (everything not opened) still holds and is
    // enforced at the tool level.
    if (mode.allow_communicate.length > 0) delete out['communicate']
    return out
  }

  private tallyPalaceUsage(): void {
    if (!this.palaces) return
    this.palaces.loadAll()
    const known = this.bubbleStore.listAll()
    const knownIds = new Set(known.map((b) => b.id))
    const validNames = new Set(this.palaces.list().map((p) => p.name))

    for (const b of known) {
      if (this.countedBubbleIds.has(b.id)) continue
      if (b.status === 'done' && b.palaces.length > 0) {
        this.countedBubbleIds.add(b.id)
        for (const pname of b.palaces) {
          if (validNames.has(pname)) {
            this.palaceUseCounts.set(pname, (this.palaceUseCounts.get(pname) ?? 0) + 1)
          }
        }
      }
    }
    for (const id of [...this.countedBubbleIds]) {
      if (!knownIds.has(id)) this.countedBubbleIds.delete(id)
    }
  }

  private hasDebtDuePalace(nowSec: number): boolean {
    const garden = this.modeLoader.get('garden')
    if (!garden || garden.use_threshold <= 0) return false
    const cooldown = garden.min_interval_seconds
    for (const [name, count] of this.palaceUseCounts.entries()) {
      const last = this.palaceLastGardenTime.get(name)
      if (count >= garden.use_threshold && (last === undefined || nowSec - last >= cooldown)) {
        return true
      }
    }
    return false
  }

  private hasStalePalace(nowSec: number): boolean {
    if (!this.palaces) return false
    const garden = this.modeLoader.get('garden')
    if (!garden || garden.every_seconds <= 0) return false
    for (const p of this.palaces.list()) {
      const last = this.palaceLastGardenTime.get(p.name)
      if (last === undefined || nowSec - last >= garden.every_seconds) return true
    }
    return false
  }

  private selectGardenPalace(palaces: MarkdownAsset[], nowSec: number): MarkdownAsset | null {
    const garden = this.modeLoader.get('garden')
    if (!garden) return null
    const inCooldown = (p: MarkdownAsset) => {
      const last = this.palaceLastGardenTime.get(p.name)
      return last !== undefined && nowSec - last < garden.min_interval_seconds
    }
    if (garden.use_threshold > 0) {
      const due = palaces
        .filter(
          (p) => (this.palaceUseCounts.get(p.name) ?? 0) >= garden.use_threshold && !inCooldown(p),
        )
        .sort(
          (a, b) =>
            (this.palaceUseCounts.get(b.name) ?? 0) - (this.palaceUseCounts.get(a.name) ?? 0),
        )
      if (due.length > 0) return due[0]!
    }
    const n = palaces.length
    for (let i = 0; i < n; i += 1) {
      const idx = (this.gardenIndex + i) % n
      const p = palaces[idx]!
      const last = this.palaceLastGardenTime.get(p.name)
      const isStale =
        garden.every_seconds > 0 && (last === undefined || nowSec - last >= garden.every_seconds)
      if (isStale && !inCooldown(p)) {
        this.gardenIndex = (idx + 1) % n
        return p
      }
    }
    return null
  }

  /**
   * A millisecond-scale deterministic screen for near-duplicates across all
   * long-term memories, independent of palaces. It runs at most once per the
   * garden mode's minimum interval; only a real candidate cluster spawns a
   * fresh-start garden bubble with a compact, id-bearing context block.
   */
  async runIncrementalDedupGarden(nowSec = Date.now() / 1000): Promise<boolean> {
    const garden = this.modeLoader.get('garden')
    if (!garden || !garden.enabled || !this.memory) return false
    if (this.hasActiveMode('garden')) return false
    const cooldown = garden.min_interval_seconds > 0 ? garden.min_interval_seconds : 600
    if (this.lastGlobalGardenTs > 0 && nowSec - this.lastGlobalGardenTs < cooldown) return false

    let clusters: DuplicateCluster[]
    try {
      clusters = await findDuplicateClusters(this.memory, {
        ...(this.lastGlobalGardenTs > 0
          ? { since: new Date(this.lastGlobalGardenTs * 1000).toISOString() }
          : {}),
        threshold: 0.8,
        maxClusters: 5,
        maxIncremental: 50,
      })
    } catch (err) {
      log.debug('Incremental memory dedup screen failed:', err)
      this.lastGlobalGardenTs = nowSec
      this.saveState()
      return false
    }
    this.lastGlobalGardenTs = nowSec
    if (clusters.length === 0) {
      this.saveState()
      return false
    }

    const ctx: WireMessage[] = [{ role: 'system', content: this.buildDedupContext(clusters) }]
    const spawned = await this.spawn(garden, ctx, tr('memory.dedup.goal'), { freshStart: true })
    this.saveState()
    return spawned
  }

  private buildDedupContext(clusters: DuplicateCluster[]): string {
    const lines = [tr('memory.dedup.title', { count: clusters.length })]
    clusters.forEach((cluster, index) => {
      lines.push(
        tr('memory.dedup.cluster', {
          index: index + 1,
          score: cluster.score.toFixed(2),
        }),
      )
      for (const memory of cluster.memories) {
        lines.push(
          tr('memory.dedup.item', {
            id: memory.id,
            category: memory.category,
            tags: memory.tags.length > 0 ? memory.tags.join(', ') : tr('memory.dedup.tags_none'),
            content: memory.content,
          }),
        )
      }
    })
    lines.push('', tr('memory.dedup.instruction'))
    return lines.join('\n')
  }

  private async spawnGarden(nowSec: number): Promise<boolean> {
    const garden = this.modeLoader.get('garden')
    if (!garden) {
      log.debug("Subconscious garden skipped: 'garden' mode not loaded")
      return false
    }
    if (!this.palaces || !this.memory) return false
    const allPalaces = this.palaces.loadAll()
    if (allPalaces.length === 0) {
      log.debug('Subconscious garden skipped: no palaces')
      return false
    }
    const palace = this.selectGardenPalace(allPalaces, nowSec)
    if (!palace) {
      log.debug('Subconscious garden skipped: all candidate palaces in cooldown')
      return false
    }

    this.palaceUseCounts.set(palace.name, 0)
    this.palaceLastGardenTime.set(palace.name, nowSec)

    const ctx: WireMessage[] = [
      {
        role: 'system',
        content: tr('subconscious.palace', { name: palace.name, body: palace.body }),
      },
    ]
    let memCount = 0
    if (palace.memoryTags.length > 0) {
      let mems: MemoryRecord[]
      try {
        mems = this.memory.supportsSearch
          ? await this.memory.search({
              query: palace.whenToAttach || palace.name,
              tags: palace.memoryTags,
              top_k: 30,
            })
          : await this.memory.list(undefined, 30, { tags: palace.memoryTags })
      } catch {
        mems = []
      }
      memCount = mems.length
      if (mems.length > 0) {
        const lines = [
          tr('subconscious.palace_memory_title', {
            name: palace.name,
            tags: palace.memoryTags.join(', '),
            count: mems.length,
          }),
        ]
        mems.forEach((m, idx) => {
          lines.push(
            tr('subconscious.memory_item', {
              index: idx + 1,
              id: m.id,
              category: m.category,
              content: m.content,
            }),
          )
        })
        ctx.push({ role: 'system', content: lines.join('\n') })
      }
    }
    if (memCount === 0) {
      log.debug(
        `Subconscious garden '${palace.name}': no tagged memories yet, spawning for discovery`,
      )
    }
    const goal = tr('subconscious.garden_goal', {
      name: palace.name,
      tags: palace.memoryTags.join(', ') || tr('subconscious.none'),
    })
    return this.spawn(garden, ctx, goal)
  }

  private buildTelemetryMessage(): WireMessage {
    const metaLastRun = this.modeLastRunWall.get('meta') ?? null
    const lines = [tr('subconscious.telemetry_title')]
    const changedSinceMeta: Array<{ name: string; wall: number }> = []

    for (const mode of this.modeLoader.listAll()) {
      const runCount = this.modeRunCount.get(mode.name) ?? 0
      const lastRunWall = this.modeLastRunWall.get(mode.name)
      const lastRunStr =
        lastRunWall !== undefined ? formatDateMinute(lastRunWall) : tr('subconscious.never_run')
      const recent = this.modeRecentResults.get(mode.name) ?? []
      const recentStr =
        recent.length > 0 ? recent.slice(-3).join('; ') : tr('subconscious.no_recent')

      const changedWall = this.modeLastChangedWall.get(mode.name)
      let changeTag = ''
      if (changedWall !== undefined && mode.name !== 'meta') {
        const changedStr = formatDateMinute(changedWall)
        if (metaLastRun === null || changedWall > metaLastRun) {
          changeTag = tr('subconscious.changed_unreviewed', { time: changedStr })
          changedSinceMeta.push({ name: mode.name, wall: changedWall })
        } else {
          changeTag = tr('subconscious.changed_reviewed', { time: changedStr })
        }
      }

      let cfgStr: string
      if (mode.trigger === 'periodic') {
        cfgStr = `every_n_cycles=${mode.every_n_cycles} every_seconds=${mode.every_seconds} every_n_tool_calls=${mode.every_n_tool_calls}`
      } else if (mode.trigger === 'manual') {
        cfgStr = 'manual_only=true'
      } else if (mode.trigger === 'garden') {
        cfgStr = `use_threshold=${mode.use_threshold} every_seconds=${mode.every_seconds} min_interval=${mode.min_interval_seconds}`
      } else {
        cfgStr = `cold_floor_seconds=${mode.cold_floor_seconds}`
      }
      if (mode.pre_compress) {
        cfgStr += ` pre_compress=true every_n_compressions=${mode.every_n_compressions} pre_compress_context=${mode.pre_compress_context}`
      }

      const maxC = mode.max_cycles || 'default'
      const lifecycleTags: string[] = []
      if (mode.protected) lifecycleTags.push(tr('subconscious.protected'))
      if (mode.retire_after) {
        lifecycleTags.push(tr('subconscious.retire', { condition: mode.retire_after }))
      }
      const lifecycleStr = lifecycleTags.length > 0 ? ` [${lifecycleTags.join(', ')}]` : ''
      const purposeStr = mode.purpose ? tr('subconscious.purpose', { purpose: mode.purpose }) : ''

      lines.push(
        tr('subconscious.telemetry_line', {
          name: mode.name,
          lifecycle: lifecycleStr,
          purpose: purposeStr,
          trigger: mode.trigger,
          config: cfgStr,
          max_cycles: maxC,
          count: runCount,
          last_run: lastRunStr,
          recent: recentStr,
          change: changeTag,
        }),
      )
    }

    if (lines.length === 1) {
      lines.push(tr('subconscious.no_telemetry'))
    }
    lines.push('')
    if (changedSinceMeta.length > 0) {
      lines.push(tr('subconscious.change_summary', { count: changedSinceMeta.length }))
      changedSinceMeta.sort((a, b) => b.wall - a.wall)
      for (const item of changedSinceMeta) {
        lines.push(
          tr('subconscious.change_item', {
            name: item.name,
            time: formatDateMinute(item.wall),
          }),
        )
      }
      lines.push(tr('subconscious.change_advice'))
    } else {
      const metaLastStr =
        metaLastRun !== null ? formatDateMinute(metaLastRun) : tr('subconscious.never')
      lines.push(tr('subconscious.no_changes', { time: metaLastStr }))
    }

    return { role: 'system', content: lines.join('\n') }
  }

  private hasActiveMode(mode: string): boolean {
    const bid = this.activeByMode.get(mode)
    if (!bid) return false
    const bubble = this.bubbleStore.get(bid)
    if (!bubble || bubble.isTerminal()) {
      this.activeByMode.set(mode, null)
      return false
    }
    return true
  }

  private onDone(mode: string, bubbleId: string): void {
    const bubble = this.bubbleStore.get(bubbleId)
    if (bubble) {
      this.ilog?.logSubconsciousDone({
        mode,
        bubble_id: bubbleId,
        result: bubble.result,
        cycles: bubble.cycles_used,
        elapsed_s: bubble.elapsedSeconds(),
      })
    }
    if (this.activeByMode.get(mode) === bubbleId) {
      this.activeByMode.set(mode, null)
    }

    const nowWall = Date.now() / 1000
    this.modeRunCount.set(mode, (this.modeRunCount.get(mode) ?? 0) + 1)
    this.modeLastRunWall.set(mode, nowWall)
    if (bubble) {
      const recent = this.modeRecentResults.get(mode) ?? []
      recent.push((bubble.result || '').slice(0, 200))
      this.modeRecentResults.set(mode, recent.slice(-5))
    }
    log.info(`Subconscious ${mode} done: ${bubbleId}, status=${bubble ? bubble.status : 'unknown'}`)
    this.saveState()
  }

  private buildGoal(modeName: string): string {
    if (modeName === 'audit') return tr('subconscious.goal_audit')
    if (modeName === 'explore') return tr('subconscious.goal_explore')
    if (modeName === 'introspect') return tr('subconscious.goal_introspect')
    if (modeName === 'garden') return tr('subconscious.goal_garden')
    if (modeName === 'meta') return tr('subconscious.goal_meta')
    return tr('subconscious.goal_summarize')
  }

  private buildSkillAnomalyMessage(): WireMessage | null {
    if (!this.skillsDir || !existsSync(this.skillsDir)) return null
    const anomalies: string[] = []
    for (const entry of readdirSync(this.skillsDir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      if (entry.isFile() && entry.name.endsWith('.md')) {
        anomalies.push(entry.name)
      } else if (
        entry.isDirectory() &&
        !existsSync(path.join(this.skillsDir, entry.name, 'SKILL.md'))
      ) {
        anomalies.push(tr('subconscious.missing_skill', { name: entry.name }))
      }
    }
    if (anomalies.length === 0) return null
    return {
      role: 'system',
      content: [tr('subconscious.skill_anomaly'), ...anomalies.map((a) => `- ${a}`)].join('\n'),
    }
  }

  saveState(): void {
    if (!this.statePath) return
    const nowWall = Date.now() / 1000
    const modesData: Record<string, Record<string, unknown>> = {}
    const allNames = new Set([...this.lastTime.keys(), ...this.modeRunCount.keys()])
    for (const modeName of allNames) {
      const md: Record<string, unknown> = {
        last_tool_calls: this.lastToolCalls.get(modeName) ?? 0,
        last_pre_compress_count: this.lastPreCompressCount.get(modeName) ?? 0,
      }
      const lastT = this.lastTime.get(modeName)
      if (lastT !== undefined) md['last_wall'] = lastT
      const runCount = this.modeRunCount.get(modeName) ?? 0
      if (runCount > 0) md['run_count'] = runCount
      const lastRunWall = this.modeLastRunWall.get(modeName)
      if (lastRunWall !== undefined) md['last_run_wall'] = lastRunWall
      const recent = this.modeRecentResults.get(modeName)
      if (recent && recent.length > 0) md['recent_results'] = recent
      const hash = this.modeContentHash.get(modeName)
      if (hash) md['content_hash'] = hash
      const changedWall = this.modeLastChangedWall.get(modeName)
      if (changedWall !== undefined) md['last_changed_wall'] = changedWall
      modesData[modeName] = md
    }

    const palaceUseCountsObj: Record<string, number> = {}
    for (const [k, v] of this.palaceUseCounts.entries()) palaceUseCountsObj[k] = v
    const palaceLastGardenWallObj: Record<string, number> = {}
    for (const [k, v] of this.palaceLastGardenTime.entries()) {
      palaceLastGardenWallObj[k] = v
    }

    const payload = {
      saved_at: nowWall,
      total_tool_calls: this.totalToolCalls,
      compression_count: this.compressionCount,
      garden_index: this.gardenIndex,
      last_global_garden_wall: this.lastGlobalGardenTs,
      palace_use_counts: palaceUseCountsObj,
      palace_last_garden_wall: palaceLastGardenWallObj,
      modes: modesData,
    }
    try {
      mkdirSync(path.dirname(path.resolve(this.statePath)), { recursive: true })
      writeFileSync(this.statePath, JSON.stringify(payload), 'utf8')
    } catch (err) {
      // non-fatal state write
      log.warn('Failed to save subconscious state:', err)
    }
  }

  private loadState(): void {
    if (!this.statePath || !existsSync(this.statePath)) return
    let data: Record<string, unknown>
    try {
      const parsed = JSON.parse(readFileSync(this.statePath, 'utf8')) as unknown
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return
      data = parsed as Record<string, unknown>
    } catch (err) {
      log.warn('Failed to load subconscious state:', err)
      return
    }

    if (typeof data['total_tool_calls'] === 'number') {
      this.totalToolCalls = Math.trunc(data['total_tool_calls'])
    }
    if (typeof data['compression_count'] === 'number') {
      this.compressionCount = Math.trunc(data['compression_count'])
    }
    if (typeof data['garden_index'] === 'number') {
      this.gardenIndex = Math.trunc(data['garden_index'])
    }
    if (typeof data['last_global_garden_wall'] === 'number') {
      this.lastGlobalGardenTs = data['last_global_garden_wall']
    }
    const loadedCounts = data['palace_use_counts']
    if (loadedCounts && typeof loadedCounts === 'object' && !Array.isArray(loadedCounts)) {
      for (const [k, v] of Object.entries(loadedCounts as Record<string, unknown>)) {
        if (typeof v === 'number' && Number.isFinite(v)) {
          this.palaceUseCounts.set(k, Math.trunc(v))
        }
      }
    }
    const loadedGarden = data['palace_last_garden_wall']
    if (loadedGarden && typeof loadedGarden === 'object' && !Array.isArray(loadedGarden)) {
      for (const [k, v] of Object.entries(loadedGarden as Record<string, unknown>)) {
        if (typeof v === 'number' && Number.isFinite(v)) {
          this.palaceLastGardenTime.set(k, v)
        }
      }
    }

    const modesData = data['modes']
    if (!modesData || typeof modesData !== 'object' || Array.isArray(modesData)) return
    for (const [modeName, rawMd] of Object.entries(modesData as Record<string, unknown>)) {
      if (!rawMd || typeof rawMd !== 'object' || Array.isArray(rawMd)) continue
      const md = rawMd as Record<string, unknown>
      if (typeof md['last_tool_calls'] === 'number') {
        this.lastToolCalls.set(modeName, Math.trunc(md['last_tool_calls']))
      }
      if (typeof md['last_wall'] === 'number') {
        this.lastTime.set(modeName, md['last_wall'])
      }
      if (typeof md['last_pre_compress_count'] === 'number') {
        this.lastPreCompressCount.set(modeName, Math.trunc(md['last_pre_compress_count']))
      }
      if (typeof md['run_count'] === 'number' && md['run_count'] > 0) {
        this.modeRunCount.set(modeName, Math.trunc(md['run_count']))
      }
      if (typeof md['last_run_wall'] === 'number') {
        this.modeLastRunWall.set(modeName, md['last_run_wall'])
      }
      if (Array.isArray(md['recent_results'])) {
        this.modeRecentResults.set(modeName, md['recent_results'].map((r) => String(r)).slice(-5))
      }
      if (typeof md['content_hash'] === 'string' && md['content_hash']) {
        this.modeContentHash.set(modeName, md['content_hash'])
      }
      if (typeof md['last_changed_wall'] === 'number') {
        this.modeLastChangedWall.set(modeName, md['last_changed_wall'])
      }
    }
    log.debug('Subconscious scheduling state restored')
  }
}
