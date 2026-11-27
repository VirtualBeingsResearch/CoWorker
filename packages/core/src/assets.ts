import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { parse as parseYaml } from 'yaml'
import type { SupportedLocale } from '@coworker/contracts'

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

function splitFrontMatter(raw: string): { frontMatter: Record<string, unknown>; body: string } | null {
  if (!raw.startsWith('---')) return null
  const first = raw.indexOf('---')
  const second = raw.indexOf('---', first + 3)
  if (second < 0) return null
  const yamlText = raw.slice(first + 3, second)
  const parsed = (parseYaml(yamlText) ?? {}) as Record<string, unknown>
  return {
    frontMatter: typeof parsed === 'object' && parsed !== null ? parsed : {},
    body: raw.slice(second + 3).trim(),
  }
}

/**
 * Loads a Python-compatible Markdown asset (SKILL.md / PALACE.md / MODE.md)
 * with optional `.en.md` companion localization when locale === 'en'.
 */
export function loadMarkdownAsset(
  filePath: string,
  locale: SupportedLocale = 'zh-CN',
): MarkdownAsset | null {
  if (!existsSync(filePath)) return null
  const base = splitFrontMatter(readFileSync(filePath, 'utf8'))
  if (!base) return null
  const name = String(base.frontMatter['name'] ?? '').trim()
  if (!name) return null

  let description = String(base.frontMatter['description'] ?? '')
  let whenToAttach = String(base.frontMatter['when_to_attach'] ?? '')
  let body = base.body

  if (locale === 'en') {
    const ext = path.extname(filePath)
    const companion = path.join(
      path.dirname(filePath),
      `${path.basename(filePath, ext)}.en${ext}`,
    )
    if (existsSync(companion)) {
      const comp = splitFrontMatter(readFileSync(companion, 'utf8'))
      if (comp) {
        if (typeof comp.frontMatter['description'] === 'string' && comp.frontMatter['description']) {
          description = comp.frontMatter['description']
        }
        if (
          typeof comp.frontMatter['when_to_attach'] === 'string' &&
          comp.frontMatter['when_to_attach']
        ) {
          whenToAttach = comp.frontMatter['when_to_attach']
        }
        if (comp.body) body = comp.body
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

export class MarkdownAssetLoader {
  private readonly items = new Map<string, MarkdownAsset>()

  constructor(
    private readonly rootDir: string,
    private readonly filename: 'SKILL.md' | 'PALACE.md' | 'MODE.md',
  ) {}

  loadAll(locale: SupportedLocale = 'zh-CN'): MarkdownAsset[] {
    this.items.clear()
    if (!existsSync(this.rootDir)) return []
    const entries = readdirSync(this.rootDir, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort()
    for (const dirName of entries) {
      if (this.filename === 'MODE.md' && dirName === 'archived') {
        continue
      }
      const asset = loadMarkdownAsset(path.join(this.rootDir, dirName, this.filename), locale)
      if (asset && !this.items.has(asset.name)) {
        this.items.set(asset.name, asset)
      }
    }
    return [...this.items.values()]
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
      'Available skills:\n' +
        options.skills.map((s) => `- ${s.name}: ${s.description}`).join('\n'),
    )
  }
  if (options.palaces && options.palaces.length > 0) {
    sections.push(
      'Memory palaces:\n' +
        options.palaces.map((p) => `- ${p.name}: ${p.description}`).join('\n'),
    )
  }
  if (options.pinned && options.pinned.length > 0) {
    sections.push('Pinned context:\n' + options.pinned.join('\n\n'))
  }
  return sections.join('\n\n')
}
