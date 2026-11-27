import { existsSync, readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { parse as parseYaml } from 'yaml'
import type { SupportedLocale } from '@coworker/contracts'
import { asStringList } from './assets.js'
import type { Bubble } from './bubble.js'

export type SubconsciousTrigger = 'periodic' | 'garden' | 'cold_floor' | 'manual'
export type SubconsciousContextBuilder = 'short_term' | 'garden'
export type SubconsciousPreCompressContext = 'full' | 'slice'

const VALID_TRIGGERS = new Set<SubconsciousTrigger>(['periodic', 'garden', 'cold_floor', 'manual'])
const VALID_CONTEXT_BUILDERS = new Set<SubconsciousContextBuilder>(['short_term', 'garden'])
const VALID_PRE_COMPRESS_CONTEXTS = new Set<SubconsciousPreCompressContext>(['full', 'slice'])

export interface SubconsciousModeOptions {
  name: string
  body: string
  enabled?: boolean
  trigger?: SubconsciousTrigger
  contextBuilder?: SubconsciousContextBuilder
  everyNCycles?: number
  everySeconds?: number
  everyNToolCalls?: number
  preCompress?: boolean
  everyNCompressions?: number
  preCompressContext?: SubconsciousPreCompressContext
  coldFloorSeconds?: number
  maxCycles?: number
  goal?: string
  extraIntercepts?: string[]
  grantsTaskStore?: boolean
  injectSkillAnomalies?: boolean
  injectTelemetry?: boolean
  freshStart?: boolean
  useThreshold?: number
  minIntervalSeconds?: number
  purpose?: string
  retireAfter?: string
  protected?: boolean
}

export class SubconsciousMode {
  readonly name: string
  readonly body: string
  readonly enabled: boolean
  readonly trigger: SubconsciousTrigger
  readonly context_builder: SubconsciousContextBuilder
  readonly every_n_cycles: number
  readonly every_seconds: number
  readonly every_n_tool_calls: number
  readonly pre_compress: boolean
  readonly every_n_compressions: number
  readonly pre_compress_context: SubconsciousPreCompressContext
  readonly cold_floor_seconds: number
  readonly max_cycles: number
  readonly goal: string
  readonly extra_intercepts: string[]
  readonly grants_task_store: boolean
  readonly inject_skill_anomalies: boolean
  readonly inject_telemetry: boolean
  readonly fresh_start: boolean
  readonly use_threshold: number
  readonly min_interval_seconds: number
  readonly purpose: string
  readonly retire_after: string
  readonly protected: boolean

  constructor(opts: SubconsciousModeOptions) {
    this.name = opts.name
    this.body = opts.body
    this.enabled = opts.enabled ?? true
    this.trigger = opts.trigger ?? 'periodic'
    this.context_builder = opts.contextBuilder ?? 'short_term'
    this.every_n_cycles = opts.everyNCycles ?? 0
    this.every_seconds = opts.everySeconds ?? 0
    this.every_n_tool_calls = opts.everyNToolCalls ?? 0
    this.pre_compress = opts.preCompress ?? false
    this.every_n_compressions = opts.everyNCompressions ?? 0
    this.pre_compress_context = opts.preCompressContext ?? 'full'
    this.cold_floor_seconds = opts.coldFloorSeconds ?? 0
    this.max_cycles = opts.maxCycles ?? 0
    this.goal = opts.goal ?? ''
    this.extra_intercepts = opts.extraIntercepts ?? []
    this.grants_task_store = opts.grantsTaskStore ?? false
    this.inject_skill_anomalies = opts.injectSkillAnomalies ?? false
    this.inject_telemetry = opts.injectTelemetry ?? false
    this.fresh_start = opts.freshStart ?? false
    this.use_threshold = opts.useThreshold ?? 0
    this.min_interval_seconds = opts.minIntervalSeconds ?? 0
    this.purpose = opts.purpose ?? ''
    this.retire_after = opts.retireAfter ?? ''
    this.protected = opts.protected ?? false
  }

  renderIdentity(bubble: Bubble): string {
    return this.body
      .replaceAll('{bubble_id}', bubble.id)
      .replaceAll('{goal}', bubble.goal)
      .replaceAll('{max_cycles}', String(bubble.max_cycles))
  }
}

function splitFrontMatter(raw: string): { fm: Record<string, unknown>; body: string } | null {
  if (!raw.startsWith('---')) return null
  const second = raw.indexOf('---', 3)
  if (second < 0) return null
  try {
    const parsed = (parseYaml(raw.slice(3, second)) ?? {}) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    return {
      fm: parsed as Record<string, unknown>,
      body: raw.slice(second + 3).trim(),
    }
  } catch {
    return null
  }
}

/**
 * Loads `.coworker/subconscious/<name>/MODE.md` definitions with optional `.en.md`
 * companion localization and `archived/` exclusion.
 */
export class SubconsciousModeLoader {
  private readonly modes = new Map<string, SubconsciousMode>()

  constructor(
    private readonly modesDir: string,
    private locale: SupportedLocale = 'zh-CN',
  ) {}

  setLocale(locale: SupportedLocale): void {
    this.locale = locale
  }

  loadAll(localeOverride?: SupportedLocale): void {
    if (!existsSync(this.modesDir)) return
    const activeLocale = localeOverride ?? this.locale
    this.modes.clear()
    const dirs = readdirSync(this.modesDir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && e.name !== 'archived')
      .map((e) => e.name)
      .sort()

    for (const dirName of dirs) {
      const modePath = path.join(this.modesDir, dirName, 'MODE.md')
      if (!existsSync(modePath)) continue
      const parsed = this.parseFile(modePath, activeLocale)
      if (!parsed || this.modes.has(parsed.name)) continue
      this.modes.set(parsed.name, parsed)
    }
  }

  private parseFile(filePath: string, locale: SupportedLocale): SubconsciousMode | null {
    const base = splitFrontMatter(readFileSync(filePath, 'utf8'))
    if (!base) return null
    const fm = base.fm
    const name = String(fm['name'] ?? '').trim()
    if (!name) return null

    let body = base.body
    let goal = String(fm['goal'] ?? '')
    let purpose = String(fm['purpose'] ?? '')
    let retireAfter = String(fm['retire_after'] ?? '')

    if (locale === 'en') {
      const ext = path.extname(filePath)
      const companionPath = path.join(
        path.dirname(filePath),
        `${path.basename(filePath, ext)}.en${ext}`,
      )
      if (existsSync(companionPath)) {
        const comp = splitFrontMatter(readFileSync(companionPath, 'utf8'))
        if (comp) {
          if (comp.body) body = comp.body
          if (typeof comp.fm['goal'] === 'string' && comp.fm['goal']) goal = comp.fm['goal']
          if (typeof comp.fm['purpose'] === 'string' && comp.fm['purpose']) {
            purpose = comp.fm['purpose']
          }
          if (typeof comp.fm['retire_after'] === 'string' && comp.fm['retire_after']) {
            retireAfter = comp.fm['retire_after']
          }
        }
      }
    }

    const rawTrigger = String(fm['trigger'] ?? 'periodic') as SubconsciousTrigger
    const trigger: SubconsciousTrigger = VALID_TRIGGERS.has(rawTrigger) ? rawTrigger : 'periodic'

    const rawBuilder = String(fm['context_builder'] ?? 'short_term') as SubconsciousContextBuilder
    const contextBuilder: SubconsciousContextBuilder = VALID_CONTEXT_BUILDERS.has(rawBuilder)
      ? rawBuilder
      : 'short_term'

    const rawPreCompressCtx = String(
      fm['pre_compress_context'] ?? 'full',
    ) as SubconsciousPreCompressContext
    const preCompressContext: SubconsciousPreCompressContext = VALID_PRE_COMPRESS_CONTEXTS.has(
      rawPreCompressCtx,
    )
      ? rawPreCompressCtx
      : 'full'

    const intField = (k: string) => {
      const n = Number(fm[k] ?? 0)
      return Number.isFinite(n) ? Math.trunc(n) : 0
    }

    return new SubconsciousMode({
      name,
      body,
      enabled: fm['enabled'] !== undefined ? Boolean(fm['enabled']) : true,
      trigger,
      contextBuilder,
      everyNCycles: intField('every_n_cycles'),
      everySeconds: intField('every_seconds'),
      everyNToolCalls: intField('every_n_tool_calls'),
      preCompress: Boolean(fm['pre_compress']),
      everyNCompressions: intField('every_n_compressions'),
      preCompressContext,
      coldFloorSeconds: intField('cold_floor_seconds'),
      maxCycles: intField('max_cycles'),
      goal,
      extraIntercepts: asStringList(fm['extra_intercepts']),
      grantsTaskStore: Boolean(fm['grants_task_store']),
      injectSkillAnomalies: Boolean(fm['inject_skill_anomalies']),
      injectTelemetry: Boolean(fm['inject_telemetry']),
      freshStart: Boolean(fm['fresh_start']),
      useThreshold: intField('use_threshold'),
      minIntervalSeconds: intField('min_interval_seconds'),
      purpose,
      retireAfter,
      protected: Boolean(fm['protected']),
    })
  }

  registerMode(mode: SubconsciousMode): void {
    this.modes.set(mode.name, mode)
  }

  get(name: string): SubconsciousMode | undefined {
    return this.modes.get(name)
  }

  listAll(): SubconsciousMode[] {
    return [...this.modes.values()].filter((m) => m.enabled)
  }

  listNames(): string[] {
    return [...this.modes.keys()]
  }
}
