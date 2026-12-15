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
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, '..')
const out = path.join(root, 'dist', 'web')
const require = createRequire(import.meta.url)

/** What the page is bundled from, and the licence each is under. */
const BUNDLED = [
  'react',
  'react-dom',
  '@tiptap/core',
  '@tiptap/extension-bubble-menu',
  '@tiptap/extension-link',
  '@tiptap/extension-placeholder',
  '@tiptap/extension-typography',
  '@tiptap/pm',
  '@tiptap/starter-kit',
  'yjs',
  'y-prosemirror',
  '@hocuspocus/provider',
]

/** What the interface is built of, and of nothing else: permissive licences only. */
const ALLOWED = /^(MIT|Apache-2\.0|ISC|BSD-2-Clause|BSD-3-Clause)$/

/** What a package says of itself: found through whatever of it can be required, up to its own manifest. */
async function packageOf(name) {
  for (const entry of [`${name}/package.json`, name, `${name}/model`, `${name}/state`]) {
    try {
      let dir = path.dirname(
        require.resolve(entry, {
          paths: [root, path.resolve(root, '..', 'platform-core')],
        }),
      )
      for (let up = 0; up < 6; up++) {
        try {
          const pkg = JSON.parse(await readFile(path.join(dir, 'package.json'), 'utf8'))
          if (pkg['name'] === name) return pkg
        } catch {
          // Not this directory; the next one up may be the package's.
        }
        dir = path.join(dir, '..')
      }
    } catch {
      // Nothing of the package can be required by this name; another entry may be.
    }
  }
  return undefined
}

async function notices() {
  const lines = [
    '# Third-party notices',
    '',
    'The web client bundles the following packages. Each is under a permissive licence; the build stops if one is not.',
    '',
  ]
  for (const name of BUNDLED) {
    const pkg = await packageOf(name)
    if (!pkg) throw new Error(`Nothing could be read of ${name}`)
    const license = String(pkg['license'] ?? '')
    if (!ALLOWED.test(license))
      throw new Error(`${name} is under ${license || 'no stated licence'}`)
    lines.push(`- ${name}@${pkg['version']} — ${license} — ${pkg['repository']?.url ?? ''}`)
  }
  await writeFile(path.join(out, 'THIRD_PARTY_NOTICES.md'), `${lines.join('\n')}\n`)
}

await build({
  absWorkingDir: root,
  entryPoints: ['src/web/main.tsx'],
  outfile: path.join(out, 'app.js'),
  bundle: true,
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
await notices()
process.stdout.write(`the web client is in ${path.relative(root, out)}\n`)
