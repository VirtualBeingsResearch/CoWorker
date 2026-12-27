import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse as parseToml } from 'smol-toml'

const here = path.dirname(fileURLToPath(import.meta.url))
const pkgRoot = path.resolve(here, '..')
const catalogsRoot = path.resolve(pkgRoot, 'catalogs')
// An explicit output path lets tests bundle into a temp directory.
const outFile = process.argv[2]
  ? path.resolve(process.argv[2])
  : path.join(pkgRoot, 'dist', 'catalogs.json')
const prefix = process.argv[3]

function flatten(prefix, node, out) {
  for (const [k, v] of Object.entries(node)) {
    const full = prefix ? `${prefix}.${k}` : k
    if (typeof v === 'string') {
      out[full] = v
    } else if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
      flatten(full, v, out)
    }
  }
}

if (!existsSync(catalogsRoot)) {
  throw new Error(`Missing SSOT catalogs directory: ${catalogsRoot}`)
}

const bundle = {}
for (const locale of ['zh-CN', 'en']) {
  const dir = path.join(catalogsRoot, locale)
  const flat = {}
  for (const file of readdirSync(dir)
    .filter((f) => f.endsWith('.toml'))
    .sort()) {
    const parsed = parseToml(readFileSync(path.join(dir, file), 'utf8').replace(/\r\n/g, '\n'))
    flatten('', parsed, flat)
  }
  bundle[locale] = prefix
    ? Object.fromEntries(Object.entries(flat).filter(([key]) => key.startsWith(prefix)))
    : flat
}

mkdirSync(path.dirname(outFile), { recursive: true })
// A prefix means the bundle is generated into the source tree for a frontend
// (for example apps/web/src/i18n/hub.generated.json); keep that tracked file
// readable. The default dist/catalogs.json bundle stays compact.
const serialized = prefix ? `${JSON.stringify(bundle, null, 2)}\n` : JSON.stringify(bundle)
writeFileSync(outFile, serialized, 'utf8')
