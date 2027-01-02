import { existsSync, readFileSync } from 'node:fs'
import type { SupportedLocale } from '@coworker/contracts'
import { currentLocale, tr, withLocale } from '@coworker/i18n'
import type { MarkdownAssetLoader } from '../runtime/assets.js'
import type { RunningBuildDescription } from '../runtime/envSnapshot.js'
import type { Identity } from '../context/identity.js'
import { describeSpriteConversation, type SpriteManifest } from './sprite.js'
import { MAIN_PARTICIPANT_ID, spriteParticipantId } from './spriteMessaging.js'
import {
  createPromptTemplateToolkit,
  type PromptTemplateToolkit,
  type ResolvedPromptInstructionEntry,
  SystemPromptBuilder,
} from '../context/systemPrompt.js'

/**
 * The shared prompt pieces a sprite keeps byte-for-byte with the host: tools
 * (their schemas are sent next to this prompt), language policy, environment,
 * and the skill/palace registries. Identity, partnership, operating
 * discipline, and authorization are composed by the sprite layer.
 */
const SPRITE_BASE_TEMPLATE = '{{ENVIRONMENT}}\n\n{{LANGUAGE_POLICY}}\n\n{{SKILLS}}\n\n{{PALACES}}'

/**
 * Section variables of a sprite's system prompt. `OVERLAY` is the text the
 * main line or the caretaker wrote for this sprite; the default layout opens
 * with it, so the sprite reads its own positioning before anything else.
 * `CHANNELS` carries the channels' stable instructions, so a sprite that
 * answers a handed-over conversation knows the same rules as the main line.
 */
export const SPRITE_SYSTEM_PROMPT_VARIABLES = [
  'OVERLAY',
  'IDENTITY',
  'PARTNERSHIP',
  'GUIDELINES',
  'AUTHORIZATION',
  'CHANNELS',
  'THINKING',
  'ENVIRONMENT',
  'LANGUAGE_POLICY',
  'SKILLS',
  'PALACES',
] as const

export type SpriteSystemPromptVariable = (typeof SPRITE_SYSTEM_PROMPT_VARIABLES)[number]

/**
 * Sections a custom template must still contain: the sprite has to know who
 * it is, how it works, and which language to answer in.
 */
export const SPRITE_MANDATORY_PROMPT_VARIABLES = [
  'IDENTITY',
  'GUIDELINES',
  'LANGUAGE_POLICY',
] as const

export const SPRITE_PROMPT_TOOLKIT: PromptTemplateToolkit<typeof SPRITE_SYSTEM_PROMPT_VARIABLES> =
  createPromptTemplateToolkit(SPRITE_SYSTEM_PROMPT_VARIABLES)

/** The default layout: the overlay first, then the sprite's own sections, then the shared base. */
export const DEFAULT_SPRITE_SYSTEM_PROMPT_TEMPLATE = SPRITE_PROMPT_TOOLKIT.defaultTemplate

export class SpritePromptTemplateError extends Error {
  /** Stable reason for the admin API and the `sprite` tool to localize. */
  constructor(
    readonly code:
      | 'too_long'
      | 'unknown_variable'
      | 'standalone_variable'
      | 'duplicate_variable'
      | 'conflicting_variable'
      | 'missing_variable',
    readonly variable: string,
  ) {
    super(`${code}:${variable}`)
    this.name = 'SpritePromptTemplateError'
  }
}

/**
 * Validates a sprite's prompt template. An empty template means the default
 * layout. Beyond the shared template rules, a custom layout must keep every
 * mandatory section: a sprite that is not told who it is, how it works, or
 * which language to answer in cannot do its job.
 */
export function validateSpritePromptTemplate(raw: string): string {
  let validated: string
  try {
    validated = SPRITE_PROMPT_TOOLKIT.validate(raw)
  } catch (err) {
    const [code, variable] = String(err instanceof Error ? err.message : err).split(':', 2)
    throw new SpritePromptTemplateError(code as SpritePromptTemplateError['code'], variable ?? '')
  }
  if (!validated) return ''
  for (const variable of SPRITE_MANDATORY_PROMPT_VARIABLES) {
    const whole = new RegExp(`^\\s*\\{\\{${variable}\\}\\}\\s*$`, 'm')
    const body = new RegExp(`^\\s*\\{\\{${variable}_CONTENT\\}\\}\\s*$`, 'm')
    if (!whole.test(validated) && !body.test(validated)) {
      throw new SpritePromptTemplateError('missing_variable', variable)
    }
  }
  return validated
}

export interface SpriteSystemPromptBuilderOptions {
  manifest: SpriteManifest
  /** Display name of the main line this sprite partners with. */
  hostName?: string
  /** The sprite's own `identity/` store. */
  identity: Identity
  /** The sprite's own `identity/` directory, told to the sprite as its own. */
  identityDirectory: string
  /** The sprite's own `thinking.md`. */
  thinkingPath: string
  /** Suggested working directory shown in the authorization block. */
  workspacePath: string
  skills?: MarkdownAssetLoader | null
  palaces?: MarkdownAssetLoader | null
  /** The channels' stable instructions, the same the main line's prompt carries. */
  channelInstructions?: string[] | (() => string[])
  /** Structured `[CHANNELS]` entries with stable keys and labels for prefix diffing. */
  promptInstructionEntries?:
    readonly ResolvedPromptInstructionEntry[] | (() => readonly ResolvedPromptInstructionEntry[])
  locale?: SupportedLocale
  gitCommit?: string | null
  build?: RunningBuildDescription | null
}

/**
 * Layers a sprite's identity over the shared base prompt without copying the
 * tool protocol or the main line's survival instincts. With `allow_tick=false`
 * no `<tick>`/heartbeat instinct is injected; the sprite is told it wakes only
 * for events and alarms and must `sleep` when idle.
 */
export class SpriteSystemPromptBuilder extends SystemPromptBuilder {
  private readonly spriteOptions: SpriteSystemPromptBuilderOptions
  private readonly baseBuilder: SystemPromptBuilder
  private spriteCachedPrompt: string | null = null
  private spriteCachedSections: Record<string, string> | null = null
  private spriteCachedTemplate: string | null = null
  private spriteCachedChannelInstructionsKey: string | null = null
  private spriteCachedChannelProgressEnabled: boolean | null = null

  constructor(options: SpriteSystemPromptBuilderOptions) {
    super({
      identity: options.identity,
      skills: options.skills ?? null,
      palaces: options.palaces ?? null,
      thinkingPath: options.thinkingPath,
      gitCommit: options.gitCommit ?? null,
      build: options.build ?? null,
      locale: options.locale ?? currentLocale(),
      workingDirectory: options.workspacePath,
      channelInstructions: options.channelInstructions ?? [],
      ...(options.promptInstructionEntries !== undefined
        ? { promptInstructionEntries: options.promptInstructionEntries }
        : {}),
    })
    const locale = options.locale ?? currentLocale()
    this.spriteOptions = { ...options, locale }
    this.baseBuilder = new SystemPromptBuilder({
      identity: options.identity,
      skills: options.skills ?? null,
      palaces: options.palaces ?? null,
      thinkingPath: options.thinkingPath,
      gitCommit: options.gitCommit ?? null,
      build: options.build ?? null,
      template: SPRITE_BASE_TEMPLATE,
      locale,
      workingDirectory: options.workspacePath,
      channelInstructions: options.channelInstructions ?? [],
      ...(options.promptInstructionEntries !== undefined
        ? { promptInstructionEntries: options.promptInstructionEntries }
        : {}),
    })
  }

  override setChannelProgressEnabled(enabled: boolean): void {
    super.setChannelProgressEnabled(enabled)
    this.baseBuilder.setChannelProgressEnabled(enabled)
    this.spriteCachedPrompt = null
  }

  override refresh(): void {
    super.refresh()
    this.baseBuilder.refresh()
    this.spriteCachedPrompt = null
    this.spriteCachedSections = null
    this.spriteCachedTemplate = null
    this.spriteCachedChannelInstructionsKey = null
    this.spriteCachedChannelProgressEnabled = null
  }

  /** Replaces the manifest source and drops the cached prompt, e.g. after an authorization change. */
  setManifest(manifest: SpriteManifest): void {
    this.spriteOptions.manifest = manifest
    this.refresh()
  }

  /** The template in use: the sprite's own, or the default layout when it has none. */
  override get activeTemplate(): string {
    return this.spriteCachedTemplate ?? this.resolveTemplate()
  }

  /** The sprite's template as stored; `''` means the default layout. */
  override get rawTemplate(): string {
    return this.spriteOptions.manifest.prompt_template.trim()
  }

  /** Whether the sprite has a template of its own. */
  get hasCustomTemplate(): boolean {
    return this.rawTemplate !== ''
  }

  private resolveTemplate(): string {
    return validateSpritePromptTemplate(this.rawTemplate) || DEFAULT_SPRITE_SYSTEM_PROMPT_TEMPLATE
  }

  override build(): string {
    const locale = this.spriteOptions.locale ?? currentLocale()
    return withLocale(locale, () => {
      const channelInstructions = this.resolvePromptInstructionEntries().map((entry) => entry.text)
      const channelInstructionsKey = channelInstructions.join('\0')
      if (
        this.spriteCachedPrompt !== null &&
        this.spriteCachedChannelInstructionsKey === channelInstructionsKey &&
        this.spriteCachedChannelProgressEnabled === this.isChannelProgressEnabled
      ) {
        return this.spriteCachedPrompt
      }
      if (this.spriteCachedSections !== null && this.spriteCachedTemplate !== null) {
        // Only `[CHANNELS]` or `channelProgressEnabled` drifted: update `CHANNELS`
        // in place without re-reading frozen THINKING, SKILLS, PALACES, or timezone.
        const base = this.baseBuilder.buildSections()
        const nextSections: Record<string, string> = {
          ...this.spriteCachedSections,
          CHANNELS: base['CHANNELS'] ?? '',
        }
        const prompt = SPRITE_PROMPT_TOOLKIT.render(this.spriteCachedTemplate, nextSections)
        this.spriteCachedSections = nextSections
        this.spriteCachedPrompt = prompt
        this.spriteCachedChannelInstructionsKey = channelInstructionsKey
        this.spriteCachedChannelProgressEnabled = this.isChannelProgressEnabled
        return prompt
      }
      const template = this.resolveTemplate()
      // A custom layout that leaves no room for the overlay still keeps it:
      // the main line wrote it for this sprite, so it moves into the identity.
      const overlayInTemplate = /\{\{OVERLAY(_CONTENT)?\}\}/.test(template)
      const sections = this.buildSectionsUncached(overlayInTemplate)
      const prompt = SPRITE_PROMPT_TOOLKIT.render(template, sections)
      this.spriteCachedTemplate = template
      this.spriteCachedSections = sections
      this.spriteCachedPrompt = prompt
      this.spriteCachedChannelInstructionsKey = channelInstructionsKey
      this.spriteCachedChannelProgressEnabled = this.isChannelProgressEnabled
      return prompt
    })
  }

  /** Section values of the sprite's prompt, keyed by sprite variable. */
  override buildSections(): Record<string, string> {
    this.build()
    return { ...(this.spriteCachedSections ?? {}) }
  }

  private buildSectionsUncached(overlayInTemplate: boolean): Record<string, string> {
    const manifest = this.spriteOptions.manifest
    const hostName = this.spriteOptions.hostName?.trim() || tr('sprite.prompt.main_unnamed')
    const overlay = manifest.system_prompt_overlay.trim()

    const identityLines = [`[IDENTITY]`, tr('sprite.prompt.identity', { name: manifest.name })]
    if (manifest.name_meaning.trim()) {
      identityLines.push(
        tr('sprite.prompt.name_meaning', { meaning: manifest.name_meaning.trim() }),
      )
    }
    identityLines.push(tr('sprite.prompt.named_by', { host: hostName }))
    if (manifest.role.trim()) {
      identityLines.push(tr('sprite.prompt.role', { role: manifest.role.trim() }))
    }
    const personality = this.spriteOptions.identity.personality.trim()
    if (personality) identityLines.push(personality)
    if (overlay && !overlayInTemplate) identityLines.push(overlay)
    // Who to reach, and whose partner this sprite is, whatever a custom
    // template does with the rest: a sprite that cannot be addressed, or
    // mistakes itself for its host, cannot do its job.
    identityLines.push(
      tr('sprite.prompt.anchor', {
        address: spriteParticipantId(manifest.id),
        host: hostName,
        main: MAIN_PARTICIPANT_ID,
      }),
    )

    const partnership = ['[PARTNERSHIP]', tr('sprite.prompt.partnership', { host: hostName })]

    const guidelines = [
      '[GUIDELINES]',
      tr('sprite.prompt.guidelines', { host: hostName, main: MAIN_PARTICIPANT_ID }),
    ]
    guidelines.push(
      manifest.allow_tick
        ? tr('sprite.prompt.tick_enabled', { host: hostName })
        : tr('sprite.prompt.tick_disabled', { host: hostName }),
    )

    const authorization = ['[AUTHORIZATION]']
    authorization.push(
      manifest.workspace_path.trim()
        ? tr('sprite.prompt.workspace', { path: this.spriteOptions.workspacePath })
        : tr('sprite.prompt.workspace_inherited', { host: hostName }),
    )
    authorization.push(
      manifest.authorized_participants.length > 0
        ? tr('sprite.prompt.participants', {
            participants: manifest.authorized_participants.join(', '),
          })
        : tr('sprite.prompt.participants_none', { host: hostName }),
    )
    authorization.push(
      manifest.bound_participants.length > 0
        ? tr('sprite.prompt.bound', {
            conversations: manifest.bound_participants
              .map((binding) => describeSpriteConversation(binding))
              .join(', '),
          })
        : tr('sprite.prompt.bound_none'),
    )
    authorization.push(tr('sprite.prompt.web_direct'))
    authorization.push(
      manifest.palaces.length > 0
        ? tr('sprite.prompt.palaces', { palaces: manifest.palaces.join(', ') })
        : tr('sprite.prompt.palaces_none'),
    )
    // The sprite's own files, by their real paths: told nothing, it would
    // follow the habit of the main line's prompt and write `data/thinking.md`,
    // which is its host's mind.
    authorization.push(
      tr('sprite.prompt.own_files', {
        thinking: this.spriteOptions.thinkingPath,
        identity_dir: this.spriteOptions.identityDirectory,
        host: hostName,
      }),
    )

    const thinkingPath = this.spriteOptions.thinkingPath
    const thinkingText = existsSync(thinkingPath) ? readFileSync(thinkingPath, 'utf8').trim() : ''

    const base = this.baseBuilder.buildSections()
    return {
      OVERLAY: overlay,
      IDENTITY: identityLines.join('\n'),
      PARTNERSHIP: partnership.join('\n'),
      GUIDELINES: guidelines.join('\n'),
      AUTHORIZATION: authorization.join('\n'),
      CHANNELS: base['CHANNELS'] ?? '',
      THINKING: thinkingText ? `[THINKING]\n${thinkingText}` : '',
      ENVIRONMENT: base['ENVIRONMENT'] ?? '',
      LANGUAGE_POLICY: base['LANGUAGE_POLICY'] ?? '',
      SKILLS: base['SKILLS'] ?? '',
      PALACES: base['PALACES'] ?? '',
    }
  }

  /**
   * Per-section previews for the template editor, in template order, with
   * `missing` marking a mandatory section a custom template left out (which
   * `validateSpritePromptTemplate` rejects before a build ever gets here).
   */
  override sectionPreviews(): Array<{
    name: string
    variable: string
    content_variable: string
    full_text: string
    content: string
    available: boolean
    lines: number
  }> {
    const sections = this.buildSections()
    const values = SPRITE_PROMPT_TOOLKIT.buildVariableValues(sections)
    return SPRITE_SYSTEM_PROMPT_VARIABLES.map((name) => {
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
