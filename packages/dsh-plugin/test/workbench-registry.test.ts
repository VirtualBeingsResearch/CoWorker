import { mkdtemp, mkdir, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { InstanceRegistry, validInstanceId } from '../src/host/workbench/registry.js'

let profile: string
let filename: string
let registry: InstanceRegistry

beforeEach(async () => {
  profile = await mkdtemp(path.join(tmpdir(), 'coworker-instance-registry-'))
  filename = path.join(profile, 'coworker-workbench', 'instances.json')
  registry = new InstanceRegistry(profile)
})

afterEach(async () => {
  await rm(profile, { recursive: true, force: true })
})

const defaults = [
  { id: 'local-default', kind: 'local', name: 'Local CoWorker' },
  { id: 'remote-default', kind: 'remote', name: 'Remote CoWorker' },
]

describe('instance registry', () => {
  it('seeds stable legacy instances once and keeps their existing data paths', async () => {
    const legacyData = path.join(profile, 'coworker-workbench', 'local')
    await mkdir(legacyData, { recursive: true })
    const marker = path.join(legacyData, 'existing.txt')
    await writeFile(marker, 'existing data')
    await expect(readFile(filename)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(registry.list()).resolves.toEqual(defaults)
    await expect(new InstanceRegistry(profile).list()).resolves.toEqual(defaults)
    await registry.remove('local-default')
    await registry.remove('remote-default')
    await expect(new InstanceRegistry(profile).list()).resolves.toEqual([])
    await expect(readFile(marker, 'utf8')).resolves.toBe('existing data')
    const fresh = await registry.add('local', 'Another instance')
    expect(validInstanceId(fresh.id)).toBe(true)
    expect(fresh.id).not.toBe('local-default')
    await expect(new InstanceRegistry(profile).list()).resolves.toEqual([fresh])
  })

  it('persists only instance metadata and validates a configured CLI without requiring it on future reads', async () => {
    const cli = path.join(profile, 'server with spaces', 'cli.mjs')
    await mkdir(path.dirname(cli))
    await writeFile(cli, '')
    const local = await registry.add('local', '  My local  ')
    const remote = await registry.add('remote', 'My remote')
    expect(local.name).toBe('My local')
    expect(local.id).not.toBe(remote.id)
    expect(validInstanceId(local.id)).toBe(true)
    expect(validInstanceId(remote.id)).toBe(true)
    const configured = await registry.update(local.id, { name: 'Renamed', entryPoint: ` ${cli} ` })
    const expected = { ...local, name: 'Renamed', entryPoint: await realpath(cli) }
    expect(configured).toEqual(expected)
    await rm(cli)
    const restored = await new InstanceRegistry(profile).list()
    expect(restored).toEqual([...defaults, expected, remote])
    restored[2]!.name = 'Mutated outside registry'
    configured.name = 'Another mutation'
    await expect(registry.list()).resolves.toEqual([...defaults, expected, remote])
    await expect(registry.update(local.id, { entryPoint: null })).resolves.toEqual({
      ...local,
      name: 'Renamed',
    })
    const raw = JSON.parse(await readFile(filename, 'utf8')) as unknown
    expect(raw).toEqual({
      version: 1,
      instances: [...defaults, { ...local, name: 'Renamed' }, remote],
    })
  })

  it('serializes changes even across registry objects for the same profile', async () => {
    const second = new InstanceRegistry(profile)
    const operations = Array.from({ length: 12 }, (_, i) =>
      (i % 2 ? second : registry).add(i % 2 ? 'remote' : 'local', `Instance ${i}`),
    )
    const created = await Promise.all(operations)
    expect(new Set(created.map((instance) => instance.id)).size).toBe(created.length)
    await Promise.all([
      second.update(created[0]!.id, { name: 'Renamed' }),
      registry.remove(created[1]!.id),
      second.update('remote-default', { name: 'Existing remote' }),
    ])
    const restored = await new InstanceRegistry(profile).list()
    expect(restored).toEqual([
      defaults[0],
      { ...defaults[1], name: 'Existing remote' },
      { ...created[0], name: 'Renamed' },
      ...created.slice(2),
    ])
    expect(await readdir(path.dirname(filename))).toEqual(['instances.json'])
  })

  it('rejects invalid mutations without losing valid entries or poisoning the queue', async () => {
    await registry.list()
    const before = await readFile(filename, 'utf8')
    const unknownId = '19eb27b4-e058-449d-8635-85d09459bd6d'
    await expect(registry.add('local', ' ')).rejects.toMatchObject({ code: 'invalid_request' })
    await expect(registry.add('local', 'x'.repeat(81))).rejects.toMatchObject({
      code: 'invalid_request',
    })
    await expect(registry.add('remote', 'Bad\nname')).rejects.toMatchObject({
      code: 'invalid_request',
    })
    await expect(registry.update(unknownId, { name: 'Missing' })).rejects.toMatchObject({
      code: 'invalid_request',
    })
    await expect(registry.remove('../escape')).rejects.toMatchObject({ code: 'invalid_request' })
    await expect(registry.update('remote-default', { entryPoint: null })).rejects.toMatchObject({
      code: 'invalid_request',
    })
    await expect(
      registry.update('local-default', { entryPoint: 'relative.js' }),
    ).rejects.toMatchObject({ code: 'invalid_request' })
    await expect(
      registry.update('local-default', {
        name: 'Ignored',
        entryPoint: path.join(profile, 'missing.js'),
      }),
    ).rejects.toMatchObject({ code: 'local_unconfigured' })
    await expect(
      registry.update('local-default', { name: 'Ignored', adminToken: 'demo-token' } as {
        name?: string
      }),
    ).rejects.toMatchObject({ code: 'invalid_request' })
    await expect(readFile(filename, 'utf8')).resolves.toBe(before)
    await expect(registry.update('local-default', { name: 'Valid name' })).resolves.toEqual({
      ...defaults[0],
      name: 'Valid name',
    })
  })

  it.each([
    '{',
    JSON.stringify({ version: 2, instances: [] }),
    JSON.stringify({ version: 1, instances: [defaults[0], defaults[0]] }),
    JSON.stringify({ version: 1, instances: [{ ...defaults[0], id: '../escape' }] }),
    JSON.stringify({ version: 1, instances: [{ ...defaults[0], kind: 'remote' }] }),
    JSON.stringify({ version: 1, instances: [{ ...defaults[0], entryPoint: 'relative.js' }] }),
    JSON.stringify({ version: 1, instances: [{ ...defaults[1], entryPoint: 'relative.js' }] }),
    JSON.stringify({ version: 1, instances: [{ ...defaults[1], adminToken: 'demo-token' }] }),
  ])('rejects corrupt or unsupported registry content without resetting it (%s)', async (raw) => {
    await mkdir(path.dirname(filename), { recursive: true })
    await writeFile(filename, raw)
    await expect(registry.list()).rejects.toMatchObject({ code: 'unavailable' })
    await expect(registry.add('local', 'New')).rejects.toMatchObject({ code: 'unavailable' })
    await expect(readFile(filename, 'utf8')).resolves.toBe(raw)
  })
})
