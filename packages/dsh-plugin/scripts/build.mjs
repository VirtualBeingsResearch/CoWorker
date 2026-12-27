import { randomBytes } from 'node:crypto'
import { copyFile, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { writeThirdPartyNoticesFromMetafiles } from '../../../scripts/build/third-party-notices.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const workspace = path.resolve(root, '../..')
const manifest = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'))
const dist = path.join(root, 'dist')
const iconPath = path.join(workspace, 'apps/web/public/favicon.png')

const HELP = `Usage:
  node scripts/build.mjs [--result-json <filePath>]
  node scripts/build.mjs --help

Builds the dev bundle at packages/dsh-plugin/dist/bundle, plus
dist/index.js, dist/client.js and dist/icon.png for local development.
A rebuild updates the bundle in place, so a dev link stays current.

Options:
  --result-json <filePath>  After a successful build, atomically write a JSON result to filePath:
                            { name, version, mode, bundle, archive, sha256 }
                            mode is "bundle"; archive and sha256 are null.
  -h, --help                Show this help.

Exit codes: 0 success, 1 build failure, 2 invalid arguments.
`

class UsageError extends Error {}

function parseArguments(argv) {
  const options = { resultJson: undefined }
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]
    const equals = argument.indexOf('=')
    const name = equals === -1 ? argument : argument.slice(0, equals)
    const inline = equals === -1 ? undefined : argument.slice(equals + 1)
    const takeValue = (label) => {
      if (inline !== undefined) {
        if (inline === '') throw new UsageError(`${label} requires a non-empty value`)
        return inline
      }
      const value = argv[index + 1]
      if (value === undefined || value.startsWith('--')) {
        throw new UsageError(`${label} requires a value`)
      }
      index += 1
      return value
    }
    switch (name) {
      case '--result-json':
        if (options.resultJson !== undefined) {
          throw new UsageError('--result-json may only be given once')
        }
        options.resultJson = takeValue('--result-json')
        break
      default:
        throw new UsageError(`Unknown argument: ${argument}`)
    }
  }
  return options
}

async function writeJsonAtomic(filePath, value) {
  const target = path.resolve(filePath)
  const directory = path.dirname(target)
  await mkdir(directory, { recursive: true })
  const temporary = path.join(directory, `.tmp-${process.pid}-${randomBytes(6).toString('hex')}`)
  try {
    await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
    await rename(temporary, target)
  } catch (error) {
    await rm(temporary, { force: true })
    throw error
  }
}

async function buildBundle(options) {
  const icon = await readFile(iconPath)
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
      define: {
        'process.env.WS_NO_BUFFER_UTIL': 'true',
        'process.env.WS_NO_UTF_8_VALIDATE': 'true',
      },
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

  await mkdir(dist, { recursive: true })
  const noticesPath = path.join(dist, 'THIRD_PARTY_NOTICES.md')
  await writeThirdPartyNoticesFromMetafiles([host.metafile, client.metafile], root, noticesPath, {
    intro:
      'The DeepSeek Harness plugin bundles the following packages. Each is under a permissive licence; the build stops if one is not.',
  })

  const bundle = path.join(dist, 'bundle')
  await Promise.all([
    writeFile(path.join(dist, 'index.js'), hostJs.contents),
    writeFile(path.join(dist, 'client.js'), clientCode),
    writeFile(path.join(dist, 'icon.png'), icon),
  ])

  const { scripts: _scripts, devDependencies: _devDependencies, ...bundleManifest } = manifest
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

  if (options.resultJson !== undefined) {
    await writeJsonAtomic(options.resultJson, {
      name: manifest.name,
      version: manifest.version,
      mode: 'bundle',
      bundle,
      archive: null,
      sha256: null,
    })
  }

  process.stdout.write(`Built ${manifest.name}. Install from ${bundle}\n`)
}

async function main(argv) {
  if (argv[0] === '--') argv = argv.slice(1)
  if (argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(HELP)
    return 0
  }
  const options = parseArguments(argv)
  await buildBundle(options)
  return 0
}

try {
  process.exitCode = await main(process.argv.slice(2))
} catch (error) {
  if (error instanceof UsageError) {
    process.stderr.write(
      `Error: ${error.message}\nRun \`node scripts/build.mjs --help\` for usage.\n`,
    )
    process.exitCode = 2
  } else {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  }
}
