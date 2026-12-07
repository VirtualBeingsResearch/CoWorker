import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const root = fileURLToPath(new URL('../', import.meta.url))
const manifest = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'))
const dist = path.join(root, 'dist')
const bundle = path.join(dist, 'bundle')
const icon = await readFile(path.join(root, '../../web/public/favicon.png'))
const coworkerIconUrl = `data:image/png;base64,${icon.toString('base64')}`
const common = { absWorkingDir: root, bundle: true, legalComments: 'linked', write: false }

const [host, client] = await Promise.all([
  build({
    ...common,
    entryPoints: ['src/index.ts'],
    platform: 'node',
    target: 'node24',
    format: 'esm',
    banner: {
      js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);",
    },
    define: { 'process.env.WS_NO_BUFFER_UTIL': 'true', 'process.env.WS_NO_UTF_8_VALIDATE': 'true' },
    outfile: 'dist/index.js',
  }),
  build({
    ...common,
    entryPoints: ['src/client/index.tsx'],
    platform: 'browser',
    target: 'chrome120',
    format: 'cjs',
    jsx: 'automatic',
    external: ['react', 'react/jsx-runtime'],
    define: { __COWORKER_ICON_URL__: JSON.stringify(coworkerIconUrl) },
    outfile: 'dist/client.js',
  }),
])
const hostJs = host.outputFiles.find((file) => path.basename(file.path) === 'index.js')
const clientJs = client.outputFiles.find((file) => path.basename(file.path) === 'client.js')
if (!hostJs || !clientJs) throw new Error('Missing DSH Host or Client build output')
const clientCode = `window.__ModuleLoader__.load({
  id: ${JSON.stringify(manifest.name)},
  factory(require) {
    const module = { exports: {} };
    const exports = module.exports;
${clientJs.text}
    return module.exports;
  },
});\n`

await Promise.all([
  mkdir(path.join(bundle, 'dist'), { recursive: true }),
  mkdir(path.join(bundle, 'locale'), { recursive: true }),
])
const { scripts: _scripts, devDependencies: _devDependencies, ...standalone } = manifest
await Promise.all([
  writeFile(path.join(dist, 'index.js'), hostJs.contents),
  writeFile(path.join(dist, 'client.js'), clientCode),
  writeFile(path.join(dist, 'icon.png'), icon),
  writeFile(path.join(bundle, 'dist', 'index.js'), hostJs.contents),
  writeFile(path.join(bundle, 'dist', 'client.js'), clientCode),
  writeFile(path.join(bundle, 'dist', 'icon.png'), icon),
  writeFile(path.join(bundle, 'package.json'), `${JSON.stringify(standalone, null, 2)}\n`),
  ...['cordis.patch.yml', 'locale/en.json', 'locale/zh.json', 'README.md'].map((file) =>
    copyFile(path.join(root, file), path.join(bundle, file)),
  ),
])
process.stdout.write(`Built ${manifest.name}; install from ${bundle}\n`)
