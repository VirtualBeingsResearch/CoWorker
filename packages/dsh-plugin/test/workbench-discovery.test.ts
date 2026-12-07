import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  discoverLocalCoworker,
  discoverLocalCoworkerEntry,
  validateLocalCoworkerEntry,
  type LocalCoworkerDiscoveryOptions,
} from '../src/host/workbench/discovery.js'

const manifest = { name: '@coworker/server', bin: { coworker: './dist/cli.js' } }
const shimName = process.platform === 'win32' ? 'coworker.cmd' : 'coworker'

let fixture: string
let pluginPackageDir: string

beforeEach(async () => {
  fixture = await mkdtemp(path.join(tmpdir(), 'dsh-coworker-discovery-'))
  pluginPackageDir = path.join(fixture, 'profile', 'node_modules', '@virtualbeings', 'im')
  await mkdir(pluginPackageDir, { recursive: true })
})

afterEach(async () => {
  await rm(fixture, { recursive: true, force: true })
})

async function file(relative: string, contents = '') {
  const absolute = path.join(fixture, relative)
  await mkdir(path.dirname(absolute), { recursive: true })
  await writeFile(absolute, contents)
  return realpath(absolute)
}

async function install(root: string, metadata: unknown = manifest) {
  await file(path.join(root, 'package.json'), JSON.stringify(metadata))
  return file(path.join(root, 'dist', 'cli.js'))
}

function discover(overrides: Partial<LocalCoworkerDiscoveryOptions> = {}) {
  return discoverLocalCoworkerEntry({ pluginPackageDir, env: {}, ...overrides })
}

function npmModules(prefix: string) {
  return process.platform === 'win32'
    ? path.join(prefix, 'node_modules')
    : path.join(prefix, 'lib', 'node_modules')
}

describe('local CoWorker CLI discovery', () => {
  it('prefers the configured script, then the environment override, then the sibling build', async () => {
    const configuredEntry = await file('manual path/cli.mjs')
    const env = { COWORKER_DSH_LOCAL_ENTRY: await file('compat/cli.cjs') }
    const sibling = await install('repo/packages/server')
    const devPlugin = path.join(fixture, 'repo', 'packages', 'dsh-plugin')
    await mkdir(devPlugin)
    await expect(
      discover({ configuredEntry: ` ${configuredEntry} `, env, pluginPackageDir: devPlugin }),
    ).resolves.toBe(configuredEntry)
    await expect(discover({ env, pluginPackageDir: devPlugin })).resolves.toBe(
      env.COWORKER_DSH_LOCAL_ENTRY,
    )
    await expect(discover({ pluginPackageDir: devPlugin })).resolves.toBe(sibling)
    const opts = { pluginPackageDir: devPlugin, env: {} }
    await expect(discoverLocalCoworker(opts)).resolves.toEqual({
      entry: sibling,
      source: 'workspace',
    })
    await expect(discoverLocalCoworker({ ...opts, env })).resolves.toEqual({
      entry: env.COWORKER_DSH_LOCAL_ENTRY,
      source: 'environment',
    })
    await expect(discoverLocalCoworker({ ...opts, env, configuredEntry })).resolves.toEqual({
      entry: configuredEntry,
      source: 'manual',
    })
  })

  it('finds the packaged runtime before a sibling workspace build', async () => {
    const devPlugin = 'repo/packages/dsh-plugin'
    const sibling = await install('repo/packages/server')
    const bundled = await install(path.join(devPlugin, 'runtime'))
    const outsideCheckout = await install(
      path.relative(fixture, path.join(pluginPackageDir, 'runtime')),
    )
    expect(sibling).not.toBe(bundled)
    await expect(discover({ pluginPackageDir: path.join(fixture, devPlugin) })).resolves.toBe(
      bundled,
    )
    await expect(discover()).resolves.toBe(outsideCheckout)
    await expect(discoverLocalCoworker({ pluginPackageDir, env: {} })).resolves.toEqual({
      entry: outsideCheckout,
      source: 'bundled',
    })
  })

  it('requires explicit entries to be absolute readable regular JavaScript files', async () => {
    const cmd = await file('manual/coworker.cmd')
    const directory = path.join(fixture, 'directory.js')
    await mkdir(directory)
    for (const invalid of ['', 'dist/cli.js', cmd, directory, path.join(fixture, 'missing.js')]) {
      await expect(validateLocalCoworkerEntry(invalid)).resolves.toBeUndefined()
    }
  })

  it('keeps an invalid manual path authoritative but skips an invalid compatibility override', async () => {
    const prefix = path.join(fixture, 'npm')
    const expected = await install(path.join(npmModules('npm'), '@coworker/server'))
    const env = { COWORKER_DSH_LOCAL_ENTRY: 'missing.js', npm_config_prefix: prefix }
    await expect(discover({ configuredEntry: 'missing.js', env })).resolves.toBeUndefined()
    await expect(discover({ env })).resolves.toBe(expected)
  })

  it('locates the sibling build from a linked plugin package and its installable bundle', async () => {
    const expected = await install('repo/packages/server')
    const devPlugin = path.join(fixture, 'repo', 'packages', 'dsh-plugin')
    const bundle = path.join(devPlugin, 'dist', 'bundle')
    await mkdir(bundle, { recursive: true })
    const linked = path.join(path.dirname(pluginPackageDir), 'linked-plugin')
    await symlink(devPlugin, linked, process.platform === 'win32' ? 'junction' : 'dir')
    await expect(discover({ pluginPackageDir: linked })).resolves.toBe(expected)
    await expect(discover({ pluginPackageDir: bundle })).resolves.toBe(expected)
    const linkedBundle = path.join(path.dirname(pluginPackageDir), 'linked-bundle')
    await symlink(bundle, linkedBundle, process.platform === 'win32' ? 'junction' : 'dir')
    await expect(discover({ pluginPackageDir: linkedBundle })).resolves.toBe(expected)
  })

  it.skipIf(process.platform !== 'win32')(
    'finds the default Windows npm global install',
    async () => {
      const entry = await install('roaming/npm/node_modules/@coworker/server')
      await expect(discover({ env: { APPDATA: path.join(fixture, 'roaming') } })).resolves.toBe(
        entry,
      )
    },
  )

  it('finds pnpm global installs', async () => {
    const pnpmHome = path.join(fixture, 'pnpm')
    const expected = await install('pnpm/global/5/node_modules/@coworker/server')
    await expect(discover({ env: { PNPM_HOME: pnpmHome } })).resolves.toBe(expected)
    await file(`pnpm/${shimName}`, 'ignored package-manager script')
    await expect(discover({ env: { PATH: pnpmHome } })).resolves.toBe(expected)
  })

  it('resolves a quoted PATH directory from a shim and the neighboring npm package', async () => {
    const prefix = 'npm global'
    const shimDirectory = process.platform === 'win32' ? prefix : path.join(prefix, 'bin')
    const expected = await install(path.join(npmModules(prefix), '@coworker/server'))
    const env = { PATH: `"${path.join(fixture, shimDirectory)}"` }
    await expect(discover({ env })).resolves.toBeUndefined()
    await file(path.join(shimDirectory, shimName), 'ignored package-manager script')
    await expect(discover({ env })).resolves.toBe(expected)
  })

  it('resolves a local package-manager .bin shim in PATH order', async () => {
    const first = await install('first/node_modules/@coworker/server')
    await install('second/node_modules/@coworker/server')
    for (const root of ['first', 'second']) await file(`${root}/node_modules/.bin/${shimName}`)
    const entries = [
      'relative',
      ...['first', 'second'].map((root) => path.join(fixture, root, 'node_modules', '.bin')),
    ]
    await expect(discover({ env: { PATH: entries.join(path.delimiter) } })).resolves.toBe(first)
  })

  it.skipIf(process.platform === 'win32')(
    'follows a POSIX bin symlink to a linked package entry',
    async () => {
      const entry = await install('anywhere/server')
      const bin = path.join(fixture, 'bin')
      await mkdir(bin)
      await symlink(entry, path.join(bin, 'coworker'))
      await expect(discover({ env: { PATH: bin } })).resolves.toBe(entry)
    },
  )

  it('ignores an executable or shim unaccompanied by a matching built package', async () => {
    await file('unsupported/coworker.exe')
    await file('unsupported/coworker-relay.exe')
    await file(`unsupported/${shimName}`)
    await file('unsupported/node_modules/@coworker/server/package.json', JSON.stringify(manifest))
    const env = { PATH: path.join(fixture, 'unsupported') }
    await expect(discover({ env })).resolves.toBeUndefined()
  })

  it('ignores malformed, unrelated, and redirected manifests', async () => {
    const modules = 'fake/node_modules/@coworker/server'
    const env = { PATH: path.join(fixture, 'fake') }
    await file(`fake/${shimName}`)
    for (const metadata of [
      { ...manifest, name: 'unrelated-package' },
      { ...manifest, bin: { coworker: './dist/other.js' } },
      { ...manifest, bin: { coworker: '../../../other.js' } },
      null,
    ]) {
      await install(modules, metadata)
      await expect(discover({ env })).resolves.toBeUndefined()
    }
    await file(`${modules}/package.json`, '{')
    await expect(discover({ env })).resolves.toBeUndefined()
  })

  it('rejects a discovered entry whose dist directory is linked outside its package', async () => {
    const root = 'fake/node_modules/@coworker/server'
    await file(`fake/${shimName}`)
    await file(`${root}/package.json`, JSON.stringify(manifest))
    const outside = await file('outside/cli.js')
    await symlink(
      path.dirname(outside),
      path.join(fixture, root, 'dist'),
      process.platform === 'win32' ? 'junction' : 'dir',
    )
    await expect(discover({ env: { PATH: path.join(fixture, 'fake') } })).resolves.toBeUndefined()
  })
})
