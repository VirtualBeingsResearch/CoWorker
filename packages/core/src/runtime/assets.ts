import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { parse as parseYaml } from 'yaml'
import type { SupportedLocale } from '@coworker/contracts'
import { tr, withLocale } from '@coworker/i18n'
import { getLogger } from '../logger.js'

const log = getLogger('core.assets')

export interface MarkdownAsset {
  name: string
  description: string
  body: string
  version: string | null
  metadata: Record<string, unknown>
  frontMatter: Record<string, unknown>
  whenToAttach: string
  criticalSkills: string[]
  relatedSkills: string[]
  memoryTags: string[]
}

export function asStringList(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.map((v) => String(v ?? '').trim()).filter(Boolean)
  }
  if (typeof value === 'string') {
    return value
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
  }
  return []
}

/** Receives a localized reason why a Markdown asset could not be loaded. */
export type AssetWarningSink = (message: string) => void

/** Human-readable kind of a Markdown asset, as used in the catalog messages. */
export type MarkdownAssetKind = 'Skill' | 'Palace' | 'Mode'

const ASSET_KIND_BY_FILENAME: Record<string, MarkdownAssetKind> = {
  'SKILL.md': 'Skill',
  'PALACE.md': 'Palace',
  'MODE.md': 'Mode',
}

function assetKind(filePath: string): MarkdownAssetKind {
  return ASSET_KIND_BY_FILENAME[path.basename(filePath)] ?? 'Skill'
}

function errorText(err: unknown): { type: string; message: string } {
  if (err instanceof Error) return { type: err.name, message: err.message }
  return { type: typeof err, message: String(err) }
}

type SplitFrontMatter =
  | { status: 'ok'; frontMatter: Record<string, unknown>; body: string }
  | { status: 'missing' }
  | { status: 'incomplete' }
  | { status: 'invalid'; reason: string }

/**
 * Splits YAML front matter from the body the way Python does
 * (`text.split('---', 2)`), reporting why the file is unusable instead of
 * returning a bare `null`. YAML that does not parse is reported, never thrown.
 */
function splitFrontMatter(raw: string): SplitFrontMatter {
  if (!raw.startsWith('---')) return { status: 'missing' }
  const second = raw.indexOf('---', 3)
  if (second < 0) return { status: 'incomplete' }
  let parsed: unknown
  try {
    parsed = parseYaml(raw.slice(3, second)) ?? {}
  } catch (err) {
    return { status: 'invalid', reason: errorText(err).message }
  }
  const frontMatter: Record<string, unknown> =
    parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {}
  return { status: 'ok', frontMatter, body: raw.slice(second + 3).trim() }
}

/**
 * Loads a Python-compatible Markdown asset (SKILL.md / PALACE.md / MODE.md)
 * with optional `.en.md` companion localization when locale === 'en'.
 *
 * Returns `null` when the file does not exist or cannot be used. Every reason
 * is passed to `onWarning` as a localized message when one is supplied
 * (`skills/loader.py:_parse`).
 */
export function loadMarkdownAsset(
  filePath: string,
  locale: SupportedLocale = 'zh-CN',
  onWarning?: AssetWarningSink,
): MarkdownAsset | null {
  const kind = assetKind(filePath)
  // Warnings follow the locale the asset is loaded for.
  const warn = (key: string, params: Record<string, unknown>): void => {
    onWarning?.(withLocale(locale, () => tr(key, params)))
  }
  if (!existsSync(filePath)) return null
  let raw: string
  try {
    raw = readFileSync(filePath, 'utf8')
  } catch (err) {
    const info = errorText(err)
    warn('assets.read_failed', {
      kind,
      path: filePath,
      error_type: info.type,
      error: info.message,
    })
    return null
  }
  const base = splitFrontMatter(raw)
  if (base.status === 'missing') {
    warn('assets.asset_frontmatter_missing', { kind, path: filePath })
    return null
  }
  if (base.status === 'incomplete') {
    warn('assets.asset_frontmatter_incomplete', { kind, path: filePath })
    return null
  }
  if (base.status === 'invalid') {
    warn('assets.yaml_failed', { kind, path: filePath, error: base.reason })
    return null
  }
  const name = String(base.frontMatter['name'] ?? '').trim()
  if (!name) {
    warn('assets.name_missing', { kind, path: filePath })
    return null
  }

  let description = String(base.frontMatter['description'] ?? '')
  let whenToAttach = String(base.frontMatter['when_to_attach'] ?? '')
  let body = base.body

  if (locale === 'en') {
    const ext = path.extname(filePath)
    const companion = path.join(path.dirname(filePath), `${path.basename(filePath, ext)}.en${ext}`)
    if (existsSync(companion)) {
      const comp = splitFrontMatter(readFileSync(companion, 'utf8'))
      if (comp.status === 'ok') {
        if (
          typeof comp.frontMatter['description'] === 'string' &&
          comp.frontMatter['description']
        ) {
          description = comp.frontMatter['description']
        }
        if (
          typeof comp.frontMatter['when_to_attach'] === 'string' &&
          comp.frontMatter['when_to_attach']
        ) {
          whenToAttach = comp.frontMatter['when_to_attach']
        }
        if (comp.body) body = comp.body
      } else if (comp.status === 'invalid') {
        // The original file stays in use; only the localized copy is dropped.
        warn('assets.companion_invalid', { path: companion, reason: comp.reason })
      }
    }
  }

  const meta =
    typeof base.frontMatter['metadata'] === 'object' && base.frontMatter['metadata'] !== null
      ? (base.frontMatter['metadata'] as Record<string, unknown>)
      : {}
  const versionRaw = base.frontMatter['version'] ?? meta['version']

  return {
    name,
    description,
    body,
    version: versionRaw !== undefined && versionRaw !== null ? String(versionRaw) : null,
    metadata: meta,
    frontMatter: base.frontMatter,
    whenToAttach,
    criticalSkills: asStringList(base.frontMatter['critical_skills']),
    relatedSkills: asStringList(base.frontMatter['related_skills']),
    memoryTags: asStringList(base.frontMatter['memory_tags']),
  }
}

/**
 * Loads every `<rootDir>/<name>/<filename>` asset. Files that cannot be used
 * and duplicate names are skipped; the reason is reported once through
 * `consumeLoadWarnings()` so the main loop can tell the model that a skill it
 * sees listed may in fact be unavailable (`skills/loader.py`).
 */
export class MarkdownAssetLoader {
  private readonly items = new Map<string, MarkdownAsset>()
  private readonly kind: MarkdownAssetKind
  private readonly activeWarnings = new Map<string, string>()
  private pendingWarnings: string[] = []

  constructor(
    private readonly rootDir: string,
    private readonly filename: 'SKILL.md' | 'PALACE.md' | 'MODE.md',
  ) {
    this.kind = assetKind(filename)
  }

  loadAll(locale: SupportedLocale = 'zh-CN'): MarkdownAsset[] {
    this.items.clear()
    const warnings = new Map<string, string>()
    if (existsSync(this.rootDir)) {
      const entries = readdirSync(this.rootDir, { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => e.name)
        .sort()
      for (const dirName of entries) {
        if (this.filename === 'MODE.md' && dirName === 'archived') {
          continue
        }
        const file = path.join(this.rootDir, dirName, this.filename)
        const asset = loadMarkdownAsset(file, locale, (message) => {
          warnings.set(file, message)
        })
        if (!asset) continue
        if (this.items.has(asset.name)) {
          // The definition loaded first (alphabetically) is kept.
          warnings.set(
            `duplicate:${asset.name}:${file}`,
            withLocale(locale, () =>
              tr('assets.duplicate', { kind: this.kind, name: asset.name, path: file }),
            ),
          )
          continue
        }
        this.items.set(asset.name, asset)
      }
      if (log.isEnabled('debug')) {
        log.debug(`Loaded ${this.items.size} ${this.kind.toLowerCase()}s`, {
          names: [...this.items.keys()],
        })
      }
    }
    this.refreshLoadWarnings(warnings)
    return [...this.items.values()]
  }

  /** Queues the warnings that are new or changed since the previous load. */
  private refreshLoadWarnings(warnings: Map<string, string>): void {
    // Python wrote every warning on every load. A file that stays broken is
    // reported once, when it first fails: `loadAll()` runs on every prompt build.
    for (const [key, message] of warnings) {
      if (!this.activeWarnings.has(key)) log.warn(message)
    }
    const fresh = [...warnings]
      .filter(([key, message]) => this.activeWarnings.get(key) !== message)
      .map(([, message]) => message)
    // Warnings queued by an earlier load that were not consumed yet are kept.
    this.pendingWarnings = [...new Set([...this.pendingWarnings, ...fresh])]
    this.activeWarnings.clear()
    for (const [key, message] of warnings) {
      this.activeWarnings.set(key, message)
    }
  }

  /**
   * Returns the warnings queued since the previous call and clears them, so a
   * problem is reported once rather than on every prompt rebuild. A problem
   * that disappears and comes back is reported again.
   */
  consumeLoadWarnings(): string[] {
    const warnings = this.pendingWarnings
    this.pendingWarnings = []
    return warnings
  }

  get(name: string): MarkdownAsset | undefined {
    return this.items.get(name)
  }

  list(): MarkdownAsset[] {
    return [...this.items.values()]
  }
}

export interface IdentityDocument {
  content: string
  location: string
}

export function loadIdentityDocument(dataDir: string): IdentityDocument {
  const identityDir = path.join(dataDir, 'identity')
  const mdPath = path.join(identityDir, 'IDENTITY.md')
  const locPath = path.join(identityDir, 'current_location.txt')
  return {
    content: existsSync(mdPath) ? readFileSync(mdPath, 'utf8') : '',
    location: existsSync(locPath) ? readFileSync(locPath, 'utf8').trim() : '',
  }
}

export function saveIdentityDocument(dataDir: string, content: string): void {
  const identityDir = path.join(dataDir, 'identity')
  mkdirSync(identityDir, { recursive: true })
  writeFileSync(path.join(identityDir, 'IDENTITY.md'), content, 'utf8')
}

export function buildSystemPrompt(options: {
  identity?: string
  location?: string
  skills?: MarkdownAsset[]
  palaces?: MarkdownAsset[]
  pinned?: string[]
}): string {
  const sections: string[] = []
  if (options.identity?.trim()) sections.push(options.identity.trim())
  if (options.location?.trim()) sections.push(`Current location: ${options.location.trim()}`)
  if (options.skills && options.skills.length > 0) {
    sections.push(
      'Available skills:\n' + options.skills.map((s) => `- ${s.name}: ${s.description}`).join('\n'),
    )
  }
  if (options.palaces && options.palaces.length > 0) {
    sections.push(
      'Memory palaces:\n' + options.palaces.map((p) => `- ${p.name}: ${p.description}`).join('\n'),
    )
  }
  if (options.pinned && options.pinned.length > 0) {
    sections.push('Pinned context:\n' + options.pinned.join('\n\n'))
  }
  return sections.join('\n\n')
}
