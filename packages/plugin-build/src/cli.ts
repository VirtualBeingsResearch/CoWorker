#!/usr/bin/env node
import { buildPluginWeb } from './builder.js'

const HELP = `Usage:
  coworker-plugin-build [--root <dir>] [--entry <file>] [--out-dir <dir>] [--no-sourcemap]

Builds a CoWorker plugin's browser ESM bundle under dist/web/ with deterministic
CSS Modules, shared Import Map externalization checks, THIRD_PARTY_NOTICES.md,
and manifest.json.
`

function parseArgs(argv: readonly string[]) {
  const opts: {
    root?: string
    entry?: string
    outDir?: string
    sourcemap?: boolean
    help?: boolean
  } = {}
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!
    const take = (): string => {
      const value = argv[i + 1]
      if (!value) throw new Error(`Missing value for ${arg}`)
      i += 1
      return value
    }
    if (arg === '--help' || arg === '-h') opts.help = true
    else if (arg === '--root') opts.root = take()
    else if (arg === '--entry') opts.entry = take()
    else if (arg === '--out-dir') opts.outDir = take()
    else if (arg === '--no-sourcemap') opts.sourcemap = false
    else throw new Error(`Unknown option: ${arg}`)
  }
  return opts
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  if (opts.help) {
    process.stdout.write(HELP)
    return
  }
  const built = await buildPluginWeb({
    ...(opts.root ? { root: opts.root } : {}),
    ...(opts.entry ? { entry: opts.entry } : {}),
    ...(opts.outDir ? { outDir: opts.outDir } : {}),
    ...(opts.sourcemap === false ? { sourcemap: false } : {}),
  })
  process.stdout.write(
    `Built plugin web bundle -> ${built.outDir} (hash=${built.manifest.contentHash})\n`,
  )
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 1
})
