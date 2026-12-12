import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { BundledRuntime } from '../src/host/workbench/bundledRuntime.js'

let fixture: string
let root: string
let entry: string
let profile: string
let runtime: BundledRuntime

beforeEach(async () => {
  fixture = await mkdtemp(path.join(tmpdir(), 'coworker-portable-test-'))
  root = path.join(fixture, 'plugin', 'runtime')
  profile = path.join(fixture, 'profile')
  entry = path.join(root, 'dist', 'cli.js')
  await mkdir(path.dirname(entry), { recursive: true })
  await writeFile(entry, '')
  runtime = new BundledRuntime(profile, path.join(fixture, 'plugin'))
})

afterEach(async () => {
  await runtime.close()
  await rm(fixture, { recursive: true, force: true })
})

const dependencyLink = {
  path: 'node_modules/@example/dep',
  target: 'node_modules/.pnpm/dep@1.0.0/node_modules/dep',
  type: 'directory',
}

async function manifest(links: unknown[]) {
  await writeFile(
    path.join(root, 'coworker-runtime.json'),
    JSON.stringify({ id: 'a'.repeat(64), version: 1, links }),
  )
}

it('rebuilds dependency links and shares a single prepared copy', async () => {
  const target = path.join(root, dependencyLink.target)
  await mkdir(target, { recursive: true })
  await writeFile(path.join(target, 'index.js'), 'export default 42')
  await manifest([dependencyLink])
  const [first, second] = await Promise.all([runtime.prepare(entry), runtime.prepare(entry)])
  expect(first).toBe(second)
  expect(path.relative(profile, first)).toMatch(/^coworker-workbench[/\\]runtime-/)
  const directory = path.resolve(first, '../..')
  await expect(
    readFile(path.join(directory, dependencyLink.path, 'index.js'), 'utf8'),
  ).resolves.toBe('export default 42')
  await expect(readFile(path.join(root, dependencyLink.path, 'index.js'))).rejects.toMatchObject({
    code: 'ENOENT',
  })
  await runtime.close()
  await expect(readFile(first)).rejects.toMatchObject({ code: 'ENOENT' })
})

it('keeps compatibility with a directory install without a runtime manifest', async () => {
  await expect(runtime.prepare(entry)).resolves.toBe(entry)
})

it.each(['../outside', 'node_modules/../../outside', 'node_modules/dep:alt', 'node_modules/CON'])(
  'rejects invalid runtime link target %s',
  async (target) => {
    await manifest([{ ...dependencyLink, target }])
    await expect(runtime.prepare(entry)).rejects.toMatchObject({ code: 'local_start_failed' })
  },
)

it('rejects unexpected filesystem links in a packed runtime', async () => {
  const directory = path.join(fixture, 'outside')
  await mkdir(directory)
  const escape = path.join(root, 'escape')
  await symlink(directory, escape, 'junction')
  await manifest([])
  await expect(runtime.prepare(entry)).rejects.toMatchObject({ code: 'local_start_failed' })
  const staging = path.join(profile, 'coworker-workbench')
  expect(await readdir(staging)).toEqual([])
  await rm(escape)
  await expect(runtime.prepare(entry)).resolves.not.toBe(entry)
  expect(await readdir(staging)).toHaveLength(1)
})
