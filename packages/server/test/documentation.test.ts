import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')
const DOCS_DIR = path.join(ROOT, 'docs')

function walkMarkdown(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      walkMarkdown(full, out)
    } else if (entry.isFile() && entry.name.endsWith('.md')) {
      out.push(full)
    }
  }
  return out
}

function stripCode(markdown: string): string {
  return markdown
    .replaceAll(/```[\s\S]*?```/g, '')
    .replaceAll(/~~~[\s\S]*?~~~/g, '')
    .replaceAll(/`[^`\r\n]+`/g, '')
}

describe('Bilingual documentation integrity', () => {
  it('maintains paired .md and .en.md files for root guides and all docs/', () => {
    for (const base of ['README', 'CONTRIBUTING', 'SECURITY']) {
      expect(existsSync(path.join(ROOT, `${base}.md`)), `Missing ${base}.md`).toBe(true)
      expect(existsSync(path.join(ROOT, `${base}.en.md`)), `Missing ${base}.en.md`).toBe(true)
    }

    const docFiles = walkMarkdown(DOCS_DIR)
    expect(docFiles.length).toBeGreaterThan(10)

    for (const file of docFiles) {
      if (file.endsWith('.en.md')) {
        const zh = file.slice(0, -'.en.md'.length) + '.md'
        expect(existsSync(zh), `Missing Chinese companion for ${path.relative(ROOT, file)}`).toBe(
          true,
        )
      } else {
        const en = file.slice(0, -'.md'.length) + '.en.md'
        expect(existsSync(en), `Missing English companion for ${path.relative(ROOT, file)}`).toBe(
          true,
        )
      }
    }
  })

  it('has zero broken local markdown links and zero references to deleted Python runtime/scripts', () => {
    const files = [
      path.join(ROOT, 'AGENTS.md'),
      path.join(ROOT, 'README.md'),
      path.join(ROOT, 'README.en.md'),
      path.join(ROOT, 'CONTRIBUTING.md'),
      path.join(ROOT, 'CONTRIBUTING.en.md'),
      path.join(ROOT, 'SECURITY.md'),
      path.join(ROOT, 'SECURITY.en.md'),
      ...walkMarkdown(DOCS_DIR),
    ]

    const bannedPatterns = [
      'src/coworker/',
      'scripts/bump_version.py',
      'scripts/check_version.py',
      'scripts/cleanup.py',
      'scripts/configure_tauri_updater.py',
      'scripts/prepare_desktop_release.py',
      'scripts/finalize_changelog.py',
      'uv run coworker',
      'uv run pytest',
      'python -m coworker',
      'Coworker Python service',
      'Coworker Python 服务',
      'Python Coworker',
    ]

    const brokenLinks: string[] = []
    const linkPattern = /!?\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g

    for (const file of files) {
      const relFile = path.relative(ROOT, file).replaceAll('\\', '/')
      const raw = readFileSync(file, 'utf8')
      for (const banned of bannedPatterns) {
        expect(raw, `${relFile} still references deleted path/command: ${banned}`).not.toContain(
          banned,
        )
      }

      const prose = stripCode(raw)
      for (const match of prose.matchAll(linkPattern)) {
        const target = match[1]!
        if (
          target.startsWith('#') ||
          target.startsWith('http://') ||
          target.startsWith('https://') ||
          target.startsWith('mailto:') ||
          target.startsWith('tel:')
        ) {
          continue
        }
        const cleanPath = decodeURIComponent(target.split('#')[0]!.split('?')[0]!)
        if (!cleanPath) continue
        const resolved = path.resolve(path.dirname(file), cleanPath)
        if (!existsSync(resolved)) {
          brokenLinks.push(`${relFile} -> ${target}`)
        } else {
          const st = statSync(resolved)
          expect(st.isFile() || st.isDirectory()).toBe(true)
        }
      }
    }

    expect(brokenLinks, `Broken markdown links:\n${brokenLinks.join('\n')}`).toEqual([])
  })
})
