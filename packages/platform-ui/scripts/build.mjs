/**
 * Builds the page of a server into `dist/web`: one script, one stylesheet and
 * the one page that loads them. It is served by the host itself, from beside
 * its API, so the script has nothing in it but the interface — no address to
 * reach, which is the page's own.
 *
 * The same sources are bundled again, where they are mounted, into the client
 * of the DeepSeek Harness plugin (`packages/dsh-plugin/scripts/build.mjs`);
 * nothing is built twice here for it.
 *
 * Everything bundled is under the MIT licence (see `THIRD_PARTY_NOTICES.md`
 * beside the script), which is written out with it.
 */
import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, '..')
const out = path.join(root, 'dist', 'web')

/** What the interface is built of, and of nothing else: permissive licences only. */
const ALLOWED = /^(MIT|Apache-2\.0|ISC|BSD-2-Clause|BSD-3-Clause)$/

/**
 * Every npm package that went into the bundle, read from the build's own
 * manifest of inputs, so a package that arrives through another package is
 * checked and named just as one listed directly would be.
 */
function packagesOf(metafile) {
  const dirs = new Map()
  for (const key of Object.keys(metafile.inputs)) {
    const parts = path.resolve(root, key).split(path.sep)
    const at = parts.lastIndexOf('node_modules')
    if (at < 0) continue
    const rest = parts.slice(at + 1)
    let name = rest[0]
    let count = 1
    if (name.startsWith('@')) {
      name = `${name}/${rest[1]}`
      count = 2
    }
    if (name.startsWith('@coworker/')) continue
    dirs.set(name, parts.slice(0, at + 1 + count).join(path.sep))
  }
  return dirs
}

async function notices(metafile) {
  const lines = [
    '# Third-party notices',
    '',
    'The web client bundles the following packages. Each is under a permissive licence; the build stops if one is not.',
    '',
  ]
  for (const [name, dir] of [...packagesOf(metafile)].sort(([left], [right]) =>
    left < right ? -1 : left > right ? 1 : 0,
  )) {
    const pkg = JSON.parse(await readFile(path.join(dir, 'package.json'), 'utf8'))
    const license = String(pkg['license'] ?? '')
    if (!ALLOWED.test(license))
      throw new Error(`${name} is under ${license || 'no stated licence'}`)
    lines.push(`- ${name}@${pkg['version']} — ${license} — ${pkg['repository']?.url ?? ''}`)
  }
  await writeFile(path.join(out, 'THIRD_PARTY_NOTICES.md'), `${lines.join('\n')}\n`)
}

const built = await build({
  absWorkingDir: root,
  entryPoints: ['src/web/main.tsx'],
  outfile: path.join(out, 'app.js'),
  bundle: true,
  metafile: true,
  format: 'esm',
  target: 'chrome120',
  minify: true,
  legalComments: 'none',
  define: { 'process.env.NODE_ENV': '"production"' },
  logLevel: 'info',
})

await writeFile(
  path.join(out, 'index.html'),
  await readFile(path.join(root, 'src', 'web', 'index.html')),
)
await notices(built.metafile)
process.stdout.write(`the web client is in ${path.relative(root, out)}\n`)
