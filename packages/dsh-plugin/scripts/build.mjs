import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, '..')
const dist = path.join(root, 'dist')
const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'))
const require = createRequire(import.meta.url)

const BASELINE_MODULES = [
  'react',
  'react/jsx-runtime',
  'react-dom',
  'react-dom/client',
  '@deepseek-ai/cordis',
  'zod',
  '@tanstack/react-virtual',
  '@deepseek-ai/dsh-client-store',
  '@deepseek-ai/dsh-client-ui-slots',
  '@deepseek-ai/dsh-client-ui-primitives',
  '@deepseek-ai/dsh-client-ui-dockkit',
]

/** Bundle workspace packages, leave every other bare import to the installer. */
const externalPackages = {
  name: 'external-runtime-packages',
  setup(buildApi) {
    buildApi.onResolve({ filter: /^[^./]/ }, (args) => {
      if (args.kind === 'entry-point') return undefined
      if (/^[A-Za-z]:[\\/]/.test(args.path)) return undefined
      if (
        args.path.startsWith('@coworker/') ||
        args.path === '@virtualbeings/im-proto' ||
        args.path.startsWith('@virtualbeings/im-proto/')
      ) return undefined
      return { external: true }
    })
  },
}

function log(message) {
  process.stdout.write(`${message}\n`)
}

function runTypeScript() {
  const tsc = require.resolve('typescript/bin/tsc')
  execFileSync(process.execPath, [tsc, '-p', 'tsconfig.build.json'], {
    cwd: root,
    stdio: 'inherit',
  })
}

async function buildHost() {
  await build({
    entryPoints: [path.join(root, 'src/index.ts')],
    outfile: path.join(dist, 'index.js'),
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node24',
    sourcemap: true,
    legalComments: 'none',
    plugins: [externalPackages],
    logLevel: 'warning',
  })
}

async function buildCli() {
  await build({
    entryPoints: [path.resolve(root, '..', 'server', 'src', 'cli.ts')],
    outfile: path.join(dist, 'coworker-cli.js'),
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node24',
    sourcemap: false,
    legalComments: 'none',
    plugins: [externalPackages],
    logLevel: 'warning',
  })
}

/**
 * Bundle the loopback child launcher next to the CLI entry. `dist-pkg` strips
 * workspace dependencies, so the Host must not import `@coworker/server` at
 * runtime when it spawns a local teammate.
 */
async function buildLocalHost() {
  await build({
    // Bundle only the loopback launcher module, never the server package
    // index: `@coworker/server` re-exports `cli.ts`, whose entrypoint guard is
    // evaluated on import and would hijack the DSH Host process.
    entryPoints: [path.resolve(root, '..', 'server', 'src', 'localHost.ts')],
    outfile: path.join(dist, 'local-host.js'),
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node24',
    sourcemap: false,
    legalComments: 'none',
    plugins: [externalPackages],
    logLevel: 'warning',
  })
}

async function buildClient() {
  const temporary = path.join(dist, '.client.bundle.cjs')
  await build({
    entryPoints: [path.join(root, 'src/client/index.tsx')],
    outfile: temporary,
    bundle: true,
    platform: 'browser',
    format: 'cjs',
    target: 'chrome120',
    jsx: 'automatic',
    sourcemap: false,
    legalComments: 'none',
    external: BASELINE_MODULES,
    define: { 'process.env.NODE_ENV': '"production"' },
    logLevel: 'warning',
  })
  const body = readFileSync(temporary, 'utf8')
  rmSync(temporary, { force: true })
  const wrapped = `window.__ModuleLoader__.load({
  id: ${JSON.stringify(pkg.name)},
  factory(require) {
    var module = { exports: {} };
    var exports = module.exports;
${body
  .split('\n')
  .map((line) => `    ${line}`)
  .join('\n')}
    return module.exports && module.exports.default ? module.exports.default : module.exports;
  },
});
`
  writeFileSync(path.join(dist, 'client.js'), wrapped, 'utf8')
}

rmSync(dist, { recursive: true, force: true })
mkdirSync(dist, { recursive: true })
log('Building Host declarations…')
runTypeScript()
log('Bundling Host ESM…')
await buildHost()
log('Bundling local Coworker CLI entry…')
await buildCli()
log('Bundling local Coworker launcher…')
await buildLocalHost()
log('Bundling Client classic script…')
await buildClient()

const catalogs = path.resolve(root, '..', 'i18n', 'dist', 'catalogs.json')
if (!existsSync(catalogs)) {
  throw new Error('packages/i18n/dist/catalogs.json is missing; build @coworker/i18n first')
}
copyFileSync(catalogs, path.join(dist, 'catalogs.json'))

const webPublic = path.resolve(root, '..', 'server', 'public')
if (!existsSync(path.join(webPublic, 'index.html'))) {
  throw new Error(
    'packages/server/public/index.html is missing; run `npm --prefix web run build` first',
  )
}
cpSync(webPublic, path.join(dist, 'public'), { recursive: true })

for (const file of ['index.js', 'client.js', 'coworker-cli.js', 'local-host.js']) {
  execFileSync(process.execPath, ['--check', path.join(dist, file)], { stdio: 'inherit' })
}
log(`build ok: ${pkg.name}@${pkg.version}`)
