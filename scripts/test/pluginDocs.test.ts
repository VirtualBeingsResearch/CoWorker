import { existsSync, readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const pluginsDir = path.join(repoRoot, 'plugins')

interface PluginWorkspace {
  slug: string
  dir: string
  packageName: string
}

function listPluginWorkspaces(): PluginWorkspace[] {
  return readdirSync(pluginsDir, { withFileTypes: true })
    .filter(
      (entry) =>
        entry.isDirectory() && existsSync(path.join(pluginsDir, entry.name, 'package.json')),
    )
    .map((entry) => {
      const dir = path.join(pluginsDir, entry.name)
      const pkg = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8')) as {
        name?: unknown
      }
      expect(typeof pkg.name === 'string' && pkg.name.length > 0).toBe(true)
      return { slug: entry.name, dir, packageName: pkg.name as string }
    })
    .sort((a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0))
}

const workspaces = listPluginWorkspaces()
const sortedSlugs = workspaces.map((ws) => ws.slug)

function stripCodeBlocks(markdown: string): string {
  return markdown.replace(/^(?:```|~~~)[^\n]*\n[\s\S]*?^(?:```|~~~)[ \t]*$/gm, '')
}

function indexTableRows(markdown: string, heading: string): string[][] {
  const lines = markdown.split(/\r?\n/)
  const headingIndex = lines.findIndex((line) => line.trim() === heading)
  expect(headingIndex, `missing heading: ${heading}`).toBeGreaterThanOrEqual(0)

  let tableStart = -1
  for (let i = headingIndex + 1; i < lines.length; i += 1) {
    const trimmed = lines[i]!.trim()
    if (trimmed.startsWith('## ')) break
    if (trimmed.startsWith('|')) {
      tableStart = i
      break
    }
  }
  expect(tableStart, `missing table under: ${heading}`).toBeGreaterThanOrEqual(0)

  const rows: string[][] = []
  for (let i = tableStart!; i < lines.length && lines[i]!.trim().startsWith('|'); i += 1) {
    const cells = lines[i]!.trim()
      .slice(1, -1)
      .split('|')
      .map((cell) => cell.trim())
    if (cells.every((cell) => /^:?-{3,}:?$/.test(cell))) continue
    if (cells[0] === '插件 ID' || cells[0] === 'Plugin ID') continue
    rows.push(cells)
  }
  return rows
}

function stripIndexTable(markdown: string, heading: string): string {
  const lines = markdown.split(/\r?\n/)
  const headingIndex = lines.findIndex((line) => line.trim() === heading)
  if (headingIndex === -1) return markdown
  let insideIndexSection = false
  return lines
    .filter((line, index) => {
      if (index === headingIndex) {
        insideIndexSection = true
        return true
      }
      if (index > headingIndex && line.trim().startsWith('## ')) {
        insideIndexSection = false
      }
      return !(insideIndexSection && line.trim().startsWith('|'))
    })
    .join('\n')
}

describe('built-in plugin documentation guard', () => {
  it('discovers workspace plugins dynamically', () => {
    expect(workspaces.length).toBeGreaterThan(0)
  })

  it('provides paired, non-empty bilingual READMEs with required links and identities', () => {
    for (const ws of workspaces) {
      const zhPath = path.join(ws.dir, 'README.md')
      const enPath = path.join(ws.dir, 'README.en.md')
      expect(existsSync(zhPath), `${ws.slug}: missing README.md`).toBe(true)
      expect(existsSync(enPath), `${ws.slug}: missing README.en.md`).toBe(true)

      const zh = readFileSync(zhPath, 'utf8')
      const en = readFileSync(enPath, 'utf8')
      expect(zh.trim().length).toBeGreaterThan(0)
      expect(en.trim().length).toBeGreaterThan(0)

      expect(zh).toContain('](README.en.md)')
      expect(zh).toContain('](../../docs/development/plugins.md)')
      expect(en).toContain('](README.md)')
      expect(en).toContain('](../../docs/development/plugins.en.md)')

      for (const content of [zh, en]) {
        expect(content).toContain(`builtin:${ws.slug}`)
        expect(content).toContain(ws.packageName)
        expect(content).toContain(`plugins/${ws.slug}`)
      }
    }
  })

  it('keeps both index tables 1:1 with plugins/* and strictly sorted', () => {
    const zhMd = readFileSync(path.join(repoRoot, 'docs/development/plugins.md'), 'utf8')
    const enMd = readFileSync(path.join(repoRoot, 'docs/development/plugins.en.md'), 'utf8')

    const zhRows = indexTableRows(zhMd, '## 内置业务插件索引')
    const enRows = indexTableRows(enMd, '## Built-in Business Plugin Index')

    const extractSlugs = (rows: string[][], expectedSuffix: string, label: string): string[] =>
      rows.map((cells) => {
        expect(cells.length, `${label}: expected 4 columns`).toBe(4)
        const hrefMatch = cells[1]!.match(/\]\(([^)]+)\)/)
        expect(hrefMatch, `${label}: missing docs link in ${cells[0]}`).not.toBeNull()
        const href = hrefMatch![1]!
        const slugMatch = href.match(/^\.\.\/\.\.\/plugins\/([^/]+)\/README(?:\.en)?\.md$/)
        expect(slugMatch, `${label}: unexpected link ${href}`).not.toBeNull()
        const slug = slugMatch![1]!
        expect(cells[0], `${label}: plugin ID mismatch for ${slug}`).toBe(`\`builtin:${slug}\``)
        expect(href, `${label}: wrong language link for ${slug}`).toBe(
          `../../plugins/${slug}/${expectedSuffix}`,
        )
        return slug
      })

    const zhSlugs = extractSlugs(zhRows, 'README.md', 'zh index')
    const enSlugs = extractSlugs(enRows, 'README.en.md', 'en index')

    expect(new Set(zhSlugs).size).toBe(zhSlugs.length)
    expect(new Set(enSlugs).size).toBe(enSlugs.length)
    expect(zhSlugs).toEqual(sortedSlugs)
    expect(enSlugs).toEqual(sortedSlugs)
  })

  it('forbids hardcoded plugin counts in the architecture docs outside code and the index table', () => {
    const zhRaw = readFileSync(path.join(repoRoot, 'docs/development/plugins.md'), 'utf8')
    const enRaw = readFileSync(path.join(repoRoot, 'docs/development/plugins.en.md'), 'utf8')
    const zhBody = stripCodeBlocks(stripIndexTable(zhRaw, '## 内置业务插件索引'))
    const enBody = stripCodeBlocks(stripIndexTable(enRaw, '## Built-in Business Plugin Index'))

    const zhPattern = /(?:\d+|[二三四五六七八九十两]+)\s*个?(?:内置)?(?:业务|工具|信道|网络)插件/u
    const enPattern =
      /\b(?:\d+|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty)\s+(?:built-in\s+)?(?:business|tool|channel|network)\s+plugins?\b/i

    expect(zhBody.match(zhPattern)).toBeNull()
    expect(enBody.match(enPattern)).toBeNull()
  })

  it('resolves every relative Markdown link in plugin docs to an existing file or directory', () => {
    const files = [
      path.join(repoRoot, 'docs/development/plugins.md'),
      path.join(repoRoot, 'docs/development/plugins.en.md'),
      ...workspaces.flatMap((ws) => [
        path.join(ws.dir, 'README.md'),
        path.join(ws.dir, 'README.en.md'),
      ]),
    ]

    for (const file of files) {
      const body = stripCodeBlocks(readFileSync(file, 'utf8'))
      const linkPattern = /!?\[[^\]]*\]\(([^)\s]+)(?:\s+["'][^"']*["'])?\)/g
      for (const match of body.matchAll(linkPattern)) {
        let target = match[1]!.trim()
        if (
          target.startsWith('http://') ||
          target.startsWith('https://') ||
          target.startsWith('mailto:') ||
          target.startsWith('#')
        ) {
          continue
        }
        target = target.split('#')[0]!.split('?')[0]!
        if (!target) continue
        try {
          target = decodeURIComponent(target)
        } catch {
          // Keep the raw target when percent-encoding is not URI-encoded text.
        }
        const resolved = path.resolve(path.dirname(file), target)
        expect(
          existsSync(resolved),
          `${path.relative(repoRoot, file)}: broken link -> ${match[1]}`,
        ).toBe(true)
      }
    }
  })
})
