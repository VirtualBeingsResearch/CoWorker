import { spawn } from 'node:child_process'
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { copyRuntime } from './runtime-payload.mjs'
import { writeThirdPartyNoticesFromMetafiles } from '../../../scripts/build/third-party-notices.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const manifest = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'))
const workspace = path.resolve(root, '../..')
const dist = path.join(root, 'dist')
const standalone = process.argv.includes('--standalone')
const icon = await readFile(path.join(workspace, 'web/public/favicon.png'))
const common = {
  absWorkingDir: root,
  bundle: true,
  legalComments: 'linked',
  write: false,
  metafile: true,
}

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
    external: ['react', 'react/jsx-runtime', 'react-dom', 'react-dom/client'],
    outfile: 'dist/client.js',
  }),
])
const hostJs = host.outputFiles.find((file) => path.basename(file.path) === 'index.js')
const clientJs = client.outputFiles.find((file) => path.basename(file.path) === 'client.js')
const clientCss = client.outputFiles.find((file) => path.basename(file.path) === 'client.css')
if (!hostJs || !clientJs || !clientCss) throw new Error('Missing DSH Host or Client build output')
const clientCode = `window.__ModuleLoader__.load({
  id: ${JSON.stringify(manifest.name)},
  factory(require) {
    const module = { exports: {} };
    const exports = module.exports;
    const __COWORKER_UI_CSS__ = ${JSON.stringify(clientCss.text)};
${clientJs.text}
    return module.exports;
  },
});\n`

async function runPnpm(args, cwd, label, stdout = 'inherit') {
  const pnpm = process.env.npm_execpath
  if (!pnpm || !path.isAbsolute(pnpm)) throw new Error('Run this build with pnpm')
  await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [pnpm, ...args], {
      cwd,
      stdio: ['inherit', stdout, 'inherit'],
      shell: false,
    })
    child.once('error', reject)
    child.once('exit', (code, signal) => {
      if (code === 0) resolve()
      else reject(new Error(`${label} failed (${signal ?? code})`))
    })
  })
}

async function deployRuntime(directory) {
  await runPnpm(
    ['--filter', '@coworker/server', 'deploy', '--legacy', '--prod', directory],
    workspace,
    'CoWorker runtime deployment',
  )
  await Promise.all([
    readFile(path.join(directory, 'dist', 'cli.js')),
    readFile(path.join(directory, 'public', 'index.html')),
  ])
}

await mkdir(dist, { recursive: true })
const noticesPath = path.join(dist, 'THIRD_PARTY_NOTICES.md')
await writeThirdPartyNoticesFromMetafiles(
  [host.metafile, client.metafile],
  root,
  noticesPath,
  {
    intro:
      'The DeepSeek Harness plugin bundles the following packages. Each is under a permissive licence; the build stops if one is not.',
  },
)
const bundle = standalone
  ? await mkdtemp(path.join(dist, 'standalone-'))
  : path.join(dist, 'bundle')
const archive = standalone ? `${bundle}-${process.platform}-${process.arch}.tgz` : undefined
try {
  if (standalone) {
    const staging = await mkdtemp(path.join(dist, 'runtime-stage-'))
    try {
      await deployRuntime(staging)
      await copyRuntime(
        staging,
        path.join(bundle, 'runtime'),
        path.join(workspace, 'packages/server'),
      )
    } finally {
      await rm(staging, { recursive: true, force: true })
    }
  } else {
    await Promise.all([
      writeFile(path.join(dist, 'index.js'), hostJs.contents),
      writeFile(path.join(dist, 'client.js'), clientCode),
      writeFile(path.join(dist, 'icon.png'), icon),
    ])
  }
  const { scripts: _scripts, devDependencies: _devDependencies, ...bundleManifest } = manifest
  if (standalone) bundleManifest.files = [...bundleManifest.files, 'runtime']
  await Promise.all([
    mkdir(path.join(bundle, 'dist'), { recursive: true }),
    mkdir(path.join(bundle, 'locale'), { recursive: true }),
  ])
  await Promise.all([
    writeFile(path.join(bundle, 'dist', 'index.js'), hostJs.contents),
    writeFile(path.join(bundle, 'dist', 'client.js'), clientCode),
    writeFile(path.join(bundle, 'dist', 'icon.png'), icon),
    writeFile(path.join(bundle, 'package.json'), `${JSON.stringify(bundleManifest, null, 2)}\n`),
    copyFile(noticesPath, path.join(bundle, 'THIRD_PARTY_NOTICES.md')),
    ...['cordis.patch.yml', 'locale/en.json', 'locale/zh.json', 'README.md'].map((file) =>
      copyFile(path.join(root, file), path.join(bundle, file)),
    ),
  ])
  if (archive) {
    await runPnpm(['pack', '--out', archive], bundle, 'CoWorker bundle packing', 'ignore')
  }
} catch (error) {
  if (
    archive &&
    path.dirname(bundle) === dist &&
    /^standalone-[A-Za-z0-9]+$/.test(path.basename(bundle))
  ) {
    await rm(archive, { force: true })
    await rm(bundle, { recursive: true, force: true })
  }
  throw error
}
process.stdout.write(`Built ${manifest.name}. Install from ${archive ?? bundle}\n`)
