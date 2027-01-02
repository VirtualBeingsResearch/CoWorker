import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { SupportedLocale } from '@coworker/contracts'
import { currentLocale, tr, withLocale } from '@coworker/i18n'
import type { MarkdownAssetLoader } from '../runtime/assets.js'
import type { RunningBuildDescription } from '../runtime/envSnapshot.js'
import type { Identity } from './identity.js'
import { estimateTextTokens } from './tokenUtils.js'

export interface ResolvedPromptInstructionEntry {
  readonly pluginId: string
  readonly key: string
  readonly id: string
  readonly label: string
  readonly text: string
}

export interface PromptDocument {
  readonly prompt: string
  readonly sections: Record<string, string>
  readonly instructions: ResolvedPromptInstructionEntry[]
  /**
   * Hash of the active template plus non-dynamic prompt sections (everything
   * except `CHANNELS` and `THINKING`), used on startup restart to detect offline
   * edits to identity, template, skills, palaces, or build metadata without
   * invalidating cache on plugin toggles or model-authored `thinking.md`.
   */
  readonly staticPromptHash: string
}

const DYNAMIC_PROMPT_SECTIONS: ReadonlySet<string> = new Set(['CHANNELS', 'THINKING'])

/**
 * Computes a deterministic hash of the template plus static prompt sections
 * (excluding dynamic `CHANNELS` and `THINKING`). Shared by main and sprite
 * builders for graceful-restart cache freshness validation.
 */
export function computeStaticPromptHash(
  template: string,
  sections: Readonly<Record<string, string>>,
): string {
  const payload: Record<string, string> = { __template__: template }
  for (const key of Object.keys(sections).sort((a, b) => (a === b ? 0 : a < b ? -1 : 1))) {
    if (DYNAMIC_PROMPT_SECTIONS.has(key)) continue
    payload[key] = sections[key] ?? ''
  }
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex').slice(0, 16)
}

export const TICK_TAG = 'heartbeat'

export const SYSTEM_PROMPT_VARIABLES = [
  'IDENTITY',
  'ENVIRONMENT',
  'INSTINCTS',
  'GUIDELINES',
  'LANGUAGE_POLICY',
  'THINKING',
  'CHANNELS',
  'SKILLS',
  'PALACES',
] as const

export type SystemPromptVariable = (typeof SYSTEM_PROMPT_VARIABLES)[number]

export const SYSTEM_PROMPT_CONTENT_VARIABLES = SYSTEM_PROMPT_VARIABLES.map(
  (name) => `${name}_CONTENT` as const,
)

export const DEFAULT_SYSTEM_PROMPT_TEMPLATE = SYSTEM_PROMPT_VARIABLES.map(
  (name) => `{{${name}}}`,
).join('\n\n')

const PLACEHOLDER_RE = /(?<!\\)\{\{([^{}\n]*)\}\}/g
const STANDALONE_RE = /^\s*\{\{([^{}\n]*)\}\}\s*$/
const ESCAPED_RE = /\\(\{\{[A-Za-z][A-Za-z0-9_]*\}\})/g

/** A set of `{{VARIABLE}}` slots a system prompt template can be built from. */
export interface PromptTemplateToolkit<T extends readonly string[]> {
  readonly variables: T
  /** The template that lists every variable in order; an empty template means this. */
  readonly defaultTemplate: string
  /** Returns the template to use: `''` means the default. Throws on an invalid one. */
  validate(raw: string): string
  /** Section values for every variable, whole and body-only. */
  buildVariableValues(sections: Record<string, string>): Record<string, string>
  render(template: string, sections: Record<string, string>): string
}

/**
 * Template rules shared by the main line and the sprites. Each variable must
 * stand alone on its line, appear once, and not clash with its own
 * `_CONTENT` form; `{{VARIABLE}}` is the whole section including its header,
 * `{{VARIABLE_CONTENT}}` the section without the first line.
 */
export function createPromptTemplateToolkit<const T extends readonly string[]>(
  variables: T,
): PromptTemplateToolkit<T> {
  const allVars = new Set<string>([...variables, ...variables.map((name) => `${name}_CONTENT`)])
  const validate = (raw: string): string => {
    if (raw.length > 100_000) throw new Error('too_long')
    if (!raw.trim()) return ''
    const seen = new Set<string>()
    const seenSections = new Set<string>()
    for (const match of raw.matchAll(PLACEHOLDER_RE)) {
      const variable = match[1] ?? ''
      if (!allVars.has(variable)) throw new Error(`unknown_variable:${variable}`)
      const start = match.index ?? 0
      const lineStart = raw.lastIndexOf('\n', start - 1) + 1
      const lineEndIdx = raw.indexOf('\n', start + match[0].length)
      const lineEnd = lineEndIdx < 0 ? raw.length : lineEndIdx
      if (
        raw.slice(lineStart, start).trim() ||
        raw.slice(start + match[0].length, lineEnd).trim()
      ) {
        throw new Error(`standalone_variable:${variable}`)
      }
      if (seen.has(variable)) throw new Error(`duplicate_variable:${variable}`)
      const section = variable.endsWith('_CONTENT') ? variable.slice(0, -8) : variable
      if (seenSections.has(section)) throw new Error(`conflicting_variable:${section}`)
      seen.add(variable)
      seenSections.add(section)
    }
    return raw
  }
  const buildVariableValues = (sections: Record<string, string>): Record<string, string> => {
    const values: Record<string, string> = {}
    for (const name of variables) {
      const fullText = (sections[name] ?? '').trim()
      const nl = fullText.indexOf('\n')
      values[name] = fullText
      values[`${name}_CONTENT`] = nl >= 0 ? fullText.slice(nl + 1) : fullText
    }
    return values
  }
  const defaultTemplate = variables.map((name) => `{{${name}}}`).join('\n\n')
  const render = (template: string, sections: Record<string, string>): string => {
    const resolved = validate(template) || defaultTemplate
    const values = buildVariableValues(sections)
    const output: string[] = []
    let suppressNextBlank = false

    for (const line of resolved.split(/\r?\n/)) {
      const m = STANDALONE_RE.exec(line)
      if (m) {
        const variable = m[1] ?? ''
        const section = (values[variable] ?? '').trim()
        if (section) {
          output.push(...section.split(/\r?\n/))
          suppressNextBlank = false
        } else {
          suppressNextBlank = true
        }
        continue
      }
      if (suppressNextBlank && !line.trim()) {
        suppressNextBlank = false
        continue
      }
      suppressNextBlank = false
      output.push(line.replace(ESCAPED_RE, '$1'))
    }

    while (output.length > 0 && !output[0]?.trim()) output.shift()
    while (output.length > 0 && !output[output.length - 1]?.trim()) output.pop()
    return `${output.join('\n')}\n`
  }
  return { variables, defaultTemplate, validate, buildVariableValues, render }
}

const MAIN_TEMPLATE_TOOLKIT = createPromptTemplateToolkit(SYSTEM_PROMPT_VARIABLES)

export function validateSystemPromptTemplate(template: string): string {
  return MAIN_TEMPLATE_TOOLKIT.validate(template)
}

export function buildSystemPromptVariableValues(
  sections: Record<string, string>,
): Record<string, string> {
  return MAIN_TEMPLATE_TOOLKIT.buildVariableValues(sections)
}

export function resolveSystemPromptTemplate(raw: string): string {
  return validateSystemPromptTemplate(raw) || DEFAULT_SYSTEM_PROMPT_TEMPLATE
}

export function renderSystemPromptTemplate(
  template: string,
  sections: Record<string, string>,
): string {
  return MAIN_TEMPLATE_TOOLKIT.render(template, sections)
}

function timezoneLabel(): string {
  const offsetMins = -new Date().getTimezoneOffset()
  const sign = offsetMins >= 0 ? '+' : '-'
  const abs = Math.abs(offsetMins)
  const h = Math.floor(abs / 60)
  const m = abs % 60
  const offsetStr = m === 0 ? `UTC${sign}${h}` : `UTC${sign}${h}:${String(m).padStart(2, '0')}`
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Local'
  return `${tz} (${offsetStr})`
}

export interface SystemPromptBuilderOptions {
  identity: Identity
  skills?: MarkdownAssetLoader | null
  palaces?: MarkdownAssetLoader | null
  channelInstructions?: string[] | (() => string[])
  /** Structured `[CHANNELS]` entries with stable keys and labels for prefix diffing. */
  promptInstructionEntries?:
    readonly ResolvedPromptInstructionEntry[] | (() => readonly ResolvedPromptInstructionEntry[])
  thinkingPath?: string
  gitCommit?: string | null
  /** How the running build relates to the workspace sources (`describeRunningBuild`). */
  build?: RunningBuildDescription | null
  template?: string
  locale?: SupportedLocale
  channelProgressEnabled?: boolean
  /** Working directory shown in the environment section; defaults to `process.cwd()`. */
  workingDirectory?: string
}

/**
 * Authentic CoWorker SystemPromptBuilder matching `src/coworker/prompts/system_prompt.py`
 * section-for-section using the shared SSOT i18n catalogs.
 */
export class SystemPromptBuilder {
  private readonly identity: Identity
  private readonly skills: MarkdownAssetLoader | null
  private readonly palaces: MarkdownAssetLoader | null
  private readonly channelInstructionsSource: string[] | (() => string[])
  private readonly promptInstructionEntriesSource:
    | readonly ResolvedPromptInstructionEntry[]
    | (() => readonly ResolvedPromptInstructionEntry[])
    | null
  private readonly thinkingPath: string
  private readonly gitCommit: string | null
  // Not `build`: that name is the method below.
  private readonly runningBuild: RunningBuildDescription | null
  private readonly template: string
  private readonly locale: SupportedLocale
  private readonly workingDirectory: string
  private channelProgressEnabled: boolean

  constructor(options: SystemPromptBuilderOptions) {
    this.identity = options.identity
    this.skills = options.skills ?? null
    this.palaces = options.palaces ?? null
    this.channelInstructionsSource = options.channelInstructions ?? []
    this.promptInstructionEntriesSource = options.promptInstructionEntries ?? null
    this.thinkingPath = options.thinkingPath ?? path.join('data', 'thinking.md')
    this.gitCommit = options.gitCommit ?? null
    this.runningBuild = options.build ?? null
    this.template = validateSystemPromptTemplate(options.template ?? '')
    this.locale = options.locale ?? currentLocale()
    this.workingDirectory = options.workingDirectory ?? process.cwd()
    this.channelProgressEnabled = options.channelProgressEnabled ?? false
  }

  get promptLocale(): SupportedLocale {
    return this.locale
  }

  get isChannelProgressEnabled(): boolean {
    return this.channelProgressEnabled
  }

  setChannelProgressEnabled(enabled: boolean): void {
    this.channelProgressEnabled = enabled
  }

  get activeTemplate(): string {
    return this.template || DEFAULT_SYSTEM_PROMPT_TEMPLATE
  }

  get rawTemplate(): string {
    return this.template
  }

  refresh(): void {
    this.identity.load({ silent: true, ensureDir: false })
  }

  /**
   * Resolves structured `[CHANNELS]` instruction entries inside this builder's
   * prompt locale, including the synthesized `core:channel_progress` entry when
   * channel progress placeholders are active. Falls back to indexed entries
   * from legacy string-only `channelInstructions`.
   */
  resolvePromptInstructionEntries(): ResolvedPromptInstructionEntry[] {
    return withLocale(this.locale, () => {
      const normalized: ResolvedPromptInstructionEntry[] = []
      if (this.promptInstructionEntriesSource !== null) {
        const raw =
          typeof this.promptInstructionEntriesSource === 'function'
            ? this.promptInstructionEntriesSource()
            : this.promptInstructionEntriesSource
        for (const entry of raw) {
          const text = entry.text.trim()
          if (!text) continue
          normalized.push({
            pluginId: entry.pluginId,
            key: entry.key,
            id: entry.id,
            text,
            label: entry.label.trim() || entry.id || entry.key,
          })
        }
      } else {
        const rawStrings =
          typeof this.channelInstructionsSource === 'function'
            ? this.channelInstructionsSource()
            : this.channelInstructionsSource
        let idx = 0
        for (const item of rawStrings) {
          const text = item.trim()
          if (!text) continue
          const key = `channel:${idx}`
          normalized.push({
            pluginId: 'channel',
            key,
            id: key,
            label: key,
            text,
          })
          idx += 1
        }
      }
      if (normalized.length > 0 && this.channelProgressEnabled) {
        normalized.push({
          pluginId: 'core',
          key: 'core:channel_progress',
          id: 'core:channel_progress',
          label: tr('prefix.channel_progress_label'),
          text: tr('prompt.channel.progress'),
        })
      }
      return normalized
    })
  }

  private renderChannelsSection(entries: readonly ResolvedPromptInstructionEntry[]): string {
    if (entries.length === 0) return ''
    return `[CHANNELS]\n${tr('prompt.channels_intro')}\n\n${entries.map((entry) => entry.text).join('\n\n')}`
  }

  thinkingTokens(): number {
    if (!existsSync(this.thinkingPath)) return 0
    try {
      const raw = readFileSync(this.thinkingPath, 'utf8').trim()
      // Same estimator as the rest of the budget, so CJK text is not understated.
      return estimateTextTokens(raw)
    } catch {
      return 0
    }
  }

  /**
   * Pure stateless build of the full system prompt document (`prompt`,
   * `sections`, and structured `[CHANNELS]` `instructions`). Caching and
   * prefix freezing belong exclusively to `PrefixSession`.
   */
  buildDocument(): PromptDocument {
    return withLocale(this.locale, () => {
      const instructions = this.resolvePromptInstructionEntries()
      const envLines = [
        '[ENVIRONMENT]',
        tr('prompt.environment.os', { value: `${os.type()} ${os.release()}` }),
        tr('prompt.environment.architecture', { value: process.arch }),
        // The runtime is Node.js: say so instead of labelling its version and
        // executable as Python's.
        tr('prompt.environment.runtime_version', { value: `Node ${process.versions.node}` }),
        tr('prompt.environment.runtime_executable', { value: process.execPath }),
        tr('prompt.environment.working_directory', { value: this.workingDirectory }),
        tr('prompt.environment.timezone', { value: timezoneLabel() }),
      ]
      // Two separately named versions: the one the running build was made from
      // and the one the workspace is at. They differ after a pull without a
      // rebuild, which is what the build status line then explains.
      if (this.runningBuild?.runningVersion) {
        envLines.push(
          tr('prompt.environment.build_commit', { value: this.runningBuild.runningVersion }),
        )
      }
      if (this.gitCommit) {
        envLines.push(tr('prompt.environment.git_commit', { value: this.gitCommit }))
      }
      switch (this.runningBuild?.status) {
        case 'stale':
          envLines.push(tr('prompt.environment.build_stale'))
          break
        case 'stale_unversioned':
          envLines.push(tr('prompt.environment.build_stale_unversioned'))
          break
        case 'unknown':
          envLines.push(tr('prompt.environment.build_unknown'))
          break
        default:
          break
      }

      const instinctParts = [
        tr('prompt.instincts_intro', {
          count: tr(!this.identity.name ? 'prompt.count_six' : 'prompt.count_five'),
        }),
        tr('prompt.instincts', { tick_tag: TICK_TAG }),
      ]
      if (!this.identity.name) {
        instinctParts.push(tr('prompt.newborn_instinct'))
      }

      const thinkingText = existsSync(this.thinkingPath)
        ? readFileSync(this.thinkingPath, 'utf8').trim()
        : ''

      const channelsBlock = this.renderChannelsSection(instructions)

      const skillList = this.skills ? this.skills.loadAll(this.locale) : []
      const skillsText =
        skillList.length > 0
          ? skillList.map((s) => `- **${s.name}**: ${s.description}`).join('\n')
          : ''

      const palaceList = this.palaces ? this.palaces.loadAll(this.locale) : []
      const palacesText =
        palaceList.length > 0
          ? palaceList.map((p) => `- **${p.name}**: ${p.whenToAttach || p.description}`).join('\n')
          : ''

      const sections: Record<string, string> = {
        IDENTITY: `[IDENTITY]\n${this.identity.toSystemPromptSection()}`,
        ENVIRONMENT: envLines.join('\n'),
        INSTINCTS: `[INSTINCTS]\n${instinctParts.join('\n')}`,
        GUIDELINES: `[GUIDELINES]\n${tr('prompt.guidelines')}`,
        LANGUAGE_POLICY: tr('prompt.language_policy', { locale: this.locale }),
        THINKING: thinkingText ? `[THINKING]\n${thinkingText}` : '',
        CHANNELS: channelsBlock,
        SKILLS: skillsText ? `[SKILLS]\n${tr('prompt.skills_intro')}\n\n${skillsText}` : '',
        PALACES: palacesText ? `[PALACES]\n${tr('prompt.palaces_intro')}\n\n${palacesText}` : '',
      }

      const prompt = renderSystemPromptTemplate(
        this.template,
        buildSystemPromptVariableValues(sections),
      )
      return {
        prompt,
        sections,
        instructions,
        staticPromptHash: computeStaticPromptHash(this.template, sections),
      }
    })
  }

  build(): string {
    return this.buildDocument().prompt
  }

  /**
   * Section values of the current prompt, keyed by variable name, so another
   * prompt (a sprite's) can compose a subset of them with its own template.
   */
  buildSections(): Record<string, string> {
    return { ...this.buildDocument().sections }
  }

  /**
   * Skill load problems found by the most recent prompt build(es), each
   * reported once (`prompts/system_prompt.py:consume_skill_load_warnings`).
   * The main loop injects them so the model knows a listed skill is unusable.
   */
  consumeSkillLoadWarnings(): string[] {
    return this.skills ? this.skills.consumeLoadWarnings() : []
  }

  sectionPreviews(sections?: Record<string, string>): Array<{
    name: string
    variable: string
    content_variable: string
    full_text: string
    content: string
    available: boolean
    lines: number
  }> {
    const values = buildSystemPromptVariableValues(sections ?? this.buildDocument().sections)
    return SYSTEM_PROMPT_VARIABLES.map((name) => {
      const full = values[name] ?? ''
      return {
        name,
        variable: name,
        content_variable: `${name}_CONTENT`,
        full_text: full,
        content: values[`${name}_CONTENT`] ?? '',
        available: Boolean(full),
        lines: full ? full.split(/\r?\n/).length : 0,
      }
    })
  }
}
