import { existsSync, readFileSync } from 'node:fs'
import type { SupportedLocale } from '@coworker/contracts'
import { currentLocale, tr, withLocale } from '@coworker/i18n'
import type { MarkdownAssetLoader } from './assets.js'
import type { RunningBuildDescription } from './envSnapshot.js'
import type { Identity } from './identity.js'
import type { SpriteManifest } from './sprite.js'
import { SystemPromptBuilder } from './systemPrompt.js'

/**
 * The shared prompt pieces a sprite keeps byte-for-byte with the host: tools
 * (their schemas are sent next to this prompt), language policy, environment,
 * and the skill/palace registries. Identity, partnership, operating
 * discipline, and authorization are composed by the sprite layer.
 */
const SPRITE_BASE_TEMPLATE = '{{ENVIRONMENT}}\n\n{{LANGUAGE_POLICY}}\n\n{{SKILLS}}\n\n{{PALACES}}'

export interface SpriteSystemPromptBuilderOptions {
  manifest: SpriteManifest
  /** Display name of the main line this sprite partners with. */
  hostName?: string
  /** The sprite's own `identity/` store. */
  identity: Identity
  /** The sprite's own `thinking.md`. */
  thinkingPath: string
  /** Authorized working directory shown in the authorization block. */
  workspacePath: string
  skills?: MarkdownAssetLoader | null
  palaces?: MarkdownAssetLoader | null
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
    })
  }

  override refresh(): void {
    super.refresh()
    this.baseBuilder.refresh()
    this.spriteCachedPrompt = null
  }

  /** Replaces the manifest source and drops the cached prompt, e.g. after an authorization change. */
  setManifest(manifest: SpriteManifest): void {
    this.spriteOptions.manifest = manifest
    this.refresh()
  }

  override build(): string {
    if (this.spriteCachedPrompt !== null) return this.spriteCachedPrompt
    const locale = this.spriteOptions.locale ?? currentLocale()
    return withLocale(locale, () => {
      const manifest = this.spriteOptions.manifest
      const hostName = this.spriteOptions.hostName?.trim() || tr('sprite.prompt.main_unnamed')

      const identityLines = [`[IDENTITY]`, tr('sprite.prompt.identity', { name: manifest.name })]
      if (manifest.role.trim()) {
        identityLines.push(tr('sprite.prompt.role', { role: manifest.role.trim() }))
      }
      const personality = this.spriteOptions.identity.personality.trim()
      if (personality) identityLines.push(personality)
      if (manifest.system_prompt_overlay.trim()) {
        identityLines.push(manifest.system_prompt_overlay.trim())
      }

      const partnership = ['[PARTNERSHIP]', tr('sprite.prompt.partnership', { host: hostName })]

      const guidelines = ['[GUIDELINES]', tr('sprite.prompt.guidelines')]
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
        manifest.palaces.length > 0
          ? tr('sprite.prompt.palaces', { palaces: manifest.palaces.join(', ') })
          : tr('sprite.prompt.palaces_none'),
      )

      const thinkingPath = this.spriteOptions.thinkingPath
      const thinkingText = existsSync(thinkingPath) ? readFileSync(thinkingPath, 'utf8').trim() : ''

      const sections = [
        identityLines.join('\n'),
        partnership.join('\n'),
        guidelines.join('\n'),
        authorization.join('\n'),
      ]
      if (thinkingText) sections.push(`[THINKING]\n${thinkingText}`)
      const base = this.baseBuilder.build().trimEnd()
      if (base) sections.push(base)
      this.spriteCachedPrompt = `${sections.join('\n\n')}\n`
      return this.spriteCachedPrompt
    })
  }
}
