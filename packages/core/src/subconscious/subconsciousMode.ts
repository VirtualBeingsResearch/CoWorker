import { existsSync, readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { parse as parseYaml } from 'yaml'
import type { SupportedLocale } from '@coworker/contracts'
import { tr } from '@coworker/i18n'
import { asStringList } from '../runtime/assets.js'
import type { Bubble } from '../bubble/bubble.js'
import { getLogger } from '../logger.js'
import { MAIN_PARTICIPANT_ID } from '../sprite/spriteMessaging.js'

const log = getLogger('core.subconsciousMode')

export type SubconsciousTrigger = 'periodic' | 'garden' | 'cold_floor' | 'manual'
export type SubconsciousContextBuilder = 'short_term' | 'garden'
export type SubconsciousPreCompressContext = 'full' | 'slice'

const VALID_TRIGGERS = new Set<SubconsciousTrigger>(['periodic', 'garden', 'cold_floor', 'manual'])
const VALID_CONTEXT_BUILDERS = new Set<SubconsciousContextBuilder>(['short_term', 'garden'])
const VALID_PRE_COMPRESS_CONTEXTS = new Set<SubconsciousPreCompressContext>(['full', 'slice'])

/**
 * Targets a mode may open through `allow_communicate`. Deliberately narrow:
 * today only the owning runtime line (`main`), so a silent mode can report
 * mid-run like an ordinary bubble; per-owner internal service addresses join
 * this set deliberately as the runtime grows them. Sprites, rooms, other
 * bubbles, and external channels stay behind the wall no matter what a MODE
 * file asks for.
 */
const OPENABLE_COMMUNICATE_TARGETS = new Set<string>([MAIN_PARTICIPANT_ID])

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
  /** Communicate targets this mode's bubble may reach (owner line, vetted services). */
  allowCommunicate?: string[]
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
  readonly allow_communicate: string[]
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
    this.allow_communicate = opts.allowCommunicate ?? []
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

type SplitFrontMatter =
  | { status: 'ok'; fm: Record<string, unknown>; body: string }
  | { status: 'missing' }
  | { status: 'incomplete' }
  | { status: 'invalid'; reason: string }

/** Why the front matter of a file cannot be used. */
type UnusableFrontMatter = Exclude<SplitFrontMatter, { status: 'ok' }>

function errorText(err: unknown): { type: string; message: string } {
  if (err instanceof Error) return { type: err.name, message: err.message }
  return { type: typeof err, message: String(err) }
}

function splitFrontMatter(raw: string): SplitFrontMatter {
  if (!raw.startsWith('---')) return { status: 'missing' }
  const second = raw.indexOf('---', 3)
  if (second < 0) return { status: 'incomplete' }
  let parsed: unknown
  try {
    parsed = (parseYaml(raw.slice(3, second)) ?? {}) as unknown
  } catch (err) {
    return { status: 'invalid', reason: errorText(err).message }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { status: 'invalid', reason: tr('assets.frontmatter_not_mapping') }
  }
  return {
    status: 'ok',
    fm: parsed as Record<string, unknown>,
    body: raw.slice(second + 3).trim(),
  }
}

/** Says why `filePath`, loaded as a `kind` of asset, was skipped. */
function frontMatterWarning(kind: string, filePath: string, split: UnusableFrontMatter): string {
  if (split.status === 'missing') {
    return tr('assets.asset_frontmatter_missing', { kind, path: filePath })
  }
  if (split.status === 'incomplete') {
    return tr('assets.asset_frontmatter_incomplete', { kind, path: filePath })
  }
  return tr('assets.yaml_failed', { kind, path: filePath, error: split.reason })
}

/** Why a localized companion was dropped (Python `load_markdown_companion`). */
function companionReason(split: UnusableFrontMatter): string {
  if (split.status === 'missing') return tr('assets.frontmatter_missing')
  if (split.status === 'incomplete') return tr('assets.frontmatter_incomplete')
  return split.reason
}

/**
 * Loads `.coworker/subconscious/<name>/MODE.md` definitions with optional `.en.md`
 * companion localization and `archived/` exclusion.
 */
export class SubconsciousModeLoader {
  private readonly modes = new Map<string, SubconsciousMode>()
  /** Warnings of the previous load; one is reported again only after it changed or went away. */
  private activeWarnings = new Set<string>()

  constructor(
    private readonly modesDir: string,
    private locale: SupportedLocale = 'zh-CN',
  ) {}

  setLocale(locale: SupportedLocale): void {
    this.locale = locale
  }

  /**
   * Reports a problem with a MODE file. The loader runs every minute, so a
   * problem that stays is written once instead of on each load.
   */
  private warn(warnings: Set<string>, message: string): void {
    warnings.add(message)
    if (!this.activeWarnings.has(message)) log.warn(message)
  }

  loadAll(localeOverride?: SupportedLocale): void {
    if (!existsSync(this.modesDir)) return
    const activeLocale = localeOverride ?? this.locale
    this.modes.clear()
    const warnings = new Set<string>()
    const dirs = readdirSync(this.modesDir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && e.name !== 'archived')
      .map((e) => e.name)
      .sort()

    for (const dirName of dirs) {
      const modePath = path.join(this.modesDir, dirName, 'MODE.md')
      if (!existsSync(modePath)) continue
      const parsed = this.parseFile(modePath, activeLocale, warnings)
      if (!parsed) continue
      if (this.modes.has(parsed.name)) {
        this.warn(
          warnings,
          tr('assets.duplicate', {
            kind: 'SubconsciousMode',
            name: parsed.name,
            path: modePath,
          }),
        )
        continue
      }
      this.modes.set(parsed.name, parsed)
    }
    this.activeWarnings = warnings
    if (log.isEnabled('debug')) {
      log.debug(`Loaded ${this.modes.size} subconscious modes`, {
        names: [...this.modes.keys()],
      })
    }
  }

  private parseFile(
    filePath: string,
    locale: SupportedLocale,
    warnings: Set<string>,
  ): SubconsciousMode | null {
    let raw: string
    try {
      raw = readFileSync(filePath, 'utf8')
    } catch (err) {
      const info = errorText(err)
      this.warn(
        warnings,
        tr('assets.read_failed', {
          kind: 'MODE',
          path: filePath,
          error_type: info.type,
          error: info.message,
        }),
      )
      return null
    }
    const base = splitFrontMatter(raw)
    if (base.status !== 'ok') {
      this.warn(warnings, frontMatterWarning('MODE', filePath, base))
      return null
    }
    const fm = base.fm
    const name = String(fm['name'] ?? '').trim()
    if (!name) {
      this.warn(warnings, tr('assets.name_missing', { kind: 'MODE', path: filePath }))
      return null
    }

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
        let comp: SplitFrontMatter
        try {
          comp = splitFrontMatter(readFileSync(companionPath, 'utf8'))
        } catch (err) {
          comp = { status: 'invalid', reason: errorText(err).message }
        }
        if (comp.status === 'ok') {
          if (comp.body) body = comp.body
          if (typeof comp.fm['goal'] === 'string' && comp.fm['goal']) goal = comp.fm['goal']
          if (typeof comp.fm['purpose'] === 'string' && comp.fm['purpose']) {
            purpose = comp.fm['purpose']
          }
          if (typeof comp.fm['retire_after'] === 'string' && comp.fm['retire_after']) {
            retireAfter = comp.fm['retire_after']
          }
        } else {
          // The original file stays in use; only the localized copy is dropped.
          this.warn(
            warnings,
            tr('assets.companion_invalid', {
              path: companionPath,
              reason: companionReason(comp),
            }),
          )
        }
      }
    }

    const rawTrigger = String(fm['trigger'] ?? 'periodic') as SubconsciousTrigger
    if (!VALID_TRIGGERS.has(rawTrigger)) {
      this.warn(warnings, tr('log.mode_invalid_trigger', { path: filePath, value: rawTrigger }))
    }
    const trigger: SubconsciousTrigger = VALID_TRIGGERS.has(rawTrigger) ? rawTrigger : 'periodic'

    const rawBuilder = String(fm['context_builder'] ?? 'short_term') as SubconsciousContextBuilder
    if (!VALID_CONTEXT_BUILDERS.has(rawBuilder)) {
      this.warn(
        warnings,
        tr('log.mode_invalid_context_builder', { path: filePath, value: rawBuilder }),
      )
    }
    const contextBuilder: SubconsciousContextBuilder = VALID_CONTEXT_BUILDERS.has(rawBuilder)
      ? rawBuilder
      : 'short_term'

    const rawPreCompressCtx = String(
      fm['pre_compress_context'] ?? 'full',
    ) as SubconsciousPreCompressContext
    if (!VALID_PRE_COMPRESS_CONTEXTS.has(rawPreCompressCtx)) {
      this.warn(
        warnings,
        tr('log.mode_invalid_pre_compress_context', {
          path: filePath,
          value: rawPreCompressCtx,
        }),
      )
    }
    const preCompressContext: SubconsciousPreCompressContext = VALID_PRE_COMPRESS_CONTEXTS.has(
      rawPreCompressCtx,
    )
      ? rawPreCompressCtx
      : 'full'

    const intField = (k: string) => {
      const n = Number(fm[k] ?? 0)
      return Number.isFinite(n) ? Math.trunc(n) : 0
    }

    // Only the owning runtime line and vetted service addresses may be
    // opened; anything else (sprites, rooms, other bubbles, external
    // channels) is dropped with a warning instead of silently weakening the
    // wall.
    const allowCommunicate = asStringList(fm['allow_communicate']).filter((entry) => {
      if (OPENABLE_COMMUNICATE_TARGETS.has(entry)) return true
      this.warn(
        warnings,
        tr('log.mode_invalid_allow_communicate', { path: filePath, value: entry }),
      )
      return false
    })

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
      allowCommunicate,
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
