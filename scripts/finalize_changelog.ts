import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { ROOT, finalizeChangelogSection } from './bump_version.js'

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/

function isValidIsoDate(raw: string): boolean {
  if (!DATE_RE.test(raw)) return false
  const [y, m, d] = raw.split('-').map((n) => Number.parseInt(n, 10))
  if (!y || !m || !d) return false
  const dt = new Date(Date.UTC(y, m - 1, d))
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d
}

export function main(argv: string[] = process.argv.slice(2), root: string = ROOT): number {
  let version = ''
  let releasedOn = new Date().toISOString().slice(0, 10)

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!
    if (arg === '--date') {
      const next = argv[i + 1]
      if (!next) {
        console.error('error: --date requires a value')
        return 2
      }
      releasedOn = next
      i += 1
    } else if (arg.startsWith('--date=')) {
      releasedOn = arg.slice('--date='.length)
    } else if (!arg.startsWith('-') && !version) {
      version = arg
    } else {
      console.error('usage: tsx scripts/finalize_changelog.ts <version> [--date YYYY-MM-DD]')
      return 2
    }
  }

  if (!version) {
    console.error('usage: tsx scripts/finalize_changelog.ts <version> [--date YYYY-MM-DD]')
    return 2
  }
  if (!DATE_RE.test(releasedOn)) {
    console.error('error: --date must use YYYY-MM-DD')
    return 2
  }
  if (!isValidIsoDate(releasedOn)) {
    console.error('error: --date must be a valid calendar date')
    return 2
  }

  const changelogPath = path.join(root, 'CHANGELOG.md')
  try {
    const updated = finalizeChangelogSection(
      readFileSync(changelogPath, 'utf8'),
      version,
      releasedOn,
    )
    writeFileSync(changelogPath, updated, 'utf8')
  } catch (err) {
    console.error(`error: ${err instanceof Error ? err.message : String(err)}`)
    return 2
  }
  return 0
}

const isEntrypoint =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isEntrypoint) {
  process.exitCode = main()
}
