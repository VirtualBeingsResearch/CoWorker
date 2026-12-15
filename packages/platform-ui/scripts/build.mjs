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
import { writeThirdPartyNoticesFromMetafiles } from '../../../scripts/build/third-party-notices.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, '..')
const out = path.join(root, 'dist', 'web')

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
await writeThirdPartyNoticesFromMetafiles(
  [built.metafile],
  root,
  path.join(out, 'THIRD_PARTY_NOTICES.md'),
  {
    intro:
      'The web client bundles the following packages. Each is under a permissive licence; the build stops if one is not.',
  },
)
process.stdout.write(`the web client is in ${path.relative(root, out)}\n`)
