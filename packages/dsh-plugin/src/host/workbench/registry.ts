import { randomUUID } from 'node:crypto'
import { lstat, mkdir, open, readFile, rename, rm } from 'node:fs/promises'
import path from 'node:path'
import { record, WorkbenchError } from './contracts.js'
import { validateLocalCoworkerEntry } from './discovery.js'

export interface InstanceConfig {
  id: string
  kind: 'local' | 'remote'
  name: string
  entryPoint?: string
}

interface RegistryFile {
  version: 1
  instances: InstanceConfig[]
}

const maxRegistryBytes = 1024 * 1024
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/

export function validInstanceId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    (value === 'local-default' || value === 'remote-default' || uuid.test(value))
  )
}

function validKind(value: unknown): value is InstanceConfig['kind'] {
  return value === 'local' || value === 'remote'
}

function validName(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length >= 1 &&
    value.length <= 80 &&
    value === value.trim() &&
    Array.from(value).every((character) => character >= ' ' && character !== '\x7f')
  )
}

function nameFor(value: unknown): string {
  if (typeof value !== 'string' || !validName(value.trim()))
    throw new WorkbenchError('invalid_request')
  return value.trim()
}

function validEntry(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value === value.trim() &&
    !value.includes('\0') &&
    path.isAbsolute(value) &&
    /\.(?:js|mjs|cjs)$/i.test(value)
  )
}

function parseRegistry(value: unknown): RegistryFile {
  if (
    !record(value) ||
    value.version !== 1 ||
    !Array.isArray(value.instances) ||
    Object.keys(value).some((key) => key !== 'version' && key !== 'instances')
  )
    throw new WorkbenchError('unavailable')

  const ids = new Set<string>()
  const instances: InstanceConfig[] = []
  for (const row of value.instances as unknown[]) {
    if (
      !record(row) ||
      Object.keys(row).some((key) => !['id', 'kind', 'name', 'entryPoint'].includes(key)) ||
      !validInstanceId(row.id) ||
      !validKind(row.kind) ||
      !validName(row.name) ||
      ids.has(row.id) ||
      (row.id === 'local-default' && row.kind !== 'local') ||
      (row.id === 'remote-default' && row.kind !== 'remote') ||
      (row.entryPoint !== undefined && (row.kind !== 'local' || !validEntry(row.entryPoint)))
    )
      throw new WorkbenchError('unavailable')
    ids.add(row.id)
    instances.push({
      id: row.id,
      kind: row.kind,
      name: row.name,
      ...(typeof row.entryPoint === 'string' ? { entryPoint: row.entryPoint } : {}),
    })
  }
  return { version: 1, instances }
}

// All registry objects using the same profile in this Host share the write queue.
const pending = new Map<string, Promise<void>>()

/** Nonsecret instance metadata. The caller owns local data and credential lifecycles. */
export class InstanceRegistry {
  private readonly directory: string
  private readonly filename: string
  private readonly queueKey: string

  constructor(profileDirectory: string) {
    if (!path.isAbsolute(profileDirectory)) throw new WorkbenchError('invalid_request')
    this.directory = path.join(profileDirectory, 'coworker-workbench')
    this.filename = path.join(this.directory, 'instances.json')
    this.queueKey = process.platform === 'win32' ? this.filename.toLowerCase() : this.filename
  }

  list(): Promise<InstanceConfig[]> {
    return this.run(async () => (await this.load()).instances)
  }

  add(kind: InstanceConfig['kind'], name: string): Promise<InstanceConfig> {
    return this.run(async () => {
      if (!validKind(kind)) throw new WorkbenchError('invalid_request')
      const normalizedName = nameFor(name)
      const data = await this.load()
      let id = randomUUID()
      while (data.instances.some((instance) => instance.id === id)) id = randomUUID()
      const instance: InstanceConfig = { id, kind, name: normalizedName }
      data.instances.push(instance)
      await this.save(data)
      return instance
    })
  }

  update(
    id: string,
    change: { name?: string; entryPoint?: string | null },
  ): Promise<InstanceConfig> {
    return this.run(async () => {
      if (
        !record(change) ||
        Object.keys(change).some((key) => key !== 'name' && key !== 'entryPoint')
      )
        throw new WorkbenchError('invalid_request')
      const data = await this.load()
      const instance = this.find(data, id)
      if (change.name !== undefined) instance.name = nameFor(change.name)
      if (change.entryPoint !== undefined) {
        if (instance.kind !== 'local') throw new WorkbenchError('invalid_request')
        if (change.entryPoint === null) {
          delete instance.entryPoint
        } else {
          if (typeof change.entryPoint !== 'string' || !validEntry(change.entryPoint.trim()))
            throw new WorkbenchError('invalid_request')
          const canonical = await validateLocalCoworkerEntry(change.entryPoint)
          if (!canonical) throw new WorkbenchError('local_unconfigured')
          instance.entryPoint = canonical
        }
      }
      await this.save(data)
      return instance
    })
  }

  remove(id: string, cleanup?: () => Promise<void>): Promise<void> {
    return this.run(async () => {
      const data = await this.load()
      this.find(data, id)
      await this.save({
        ...data,
        instances: data.instances.filter((instance) => instance.id !== id),
      })
      if (!cleanup) return
      try {
        await cleanup()
      } catch (error) {
        // Restore the entry before other registry operations can observe the failed removal.
        await this.save(data)
        throw error
      }
    })
  }

  private find(data: RegistryFile, id: string): InstanceConfig {
    const instance = validInstanceId(id) && data.instances.find((row) => row.id === id)
    if (!instance) throw new WorkbenchError('invalid_request')
    return instance
  }

  private run<T>(operation: () => Promise<T>): Promise<T> {
    const task = (pending.get(this.queueKey) ?? Promise.resolve()).then(operation)
    const tail = task.then(
      () => undefined,
      () => undefined,
    )
    pending.set(this.queueKey, tail)
    void tail.then(() => {
      if (pending.get(this.queueKey) === tail) pending.delete(this.queueKey)
    })
    return task.catch((error: unknown) => {
      throw error instanceof WorkbenchError ? error : new WorkbenchError('unavailable')
    })
  }

  private async load(): Promise<RegistryFile> {
    const info = await lstat(this.filename).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
    })
    if (info) {
      if (!info.isFile() || info.size > maxRegistryBytes) throw new WorkbenchError('unavailable')
      const content = await readFile(this.filename, 'utf8')
      if (Buffer.byteLength(content) > maxRegistryBytes) throw new WorkbenchError('unavailable')
      return parseRegistry(JSON.parse(content) as unknown)
    }

    // Only a missing registry seeds the legacy placeholders. An empty persisted list is valid.
    const data: RegistryFile = {
      version: 1,
      instances: [
        { id: 'local-default', kind: 'local', name: 'Local CoWorker' },
        { id: 'remote-default', kind: 'remote', name: 'Remote CoWorker' },
      ],
    }
    await this.save(data)
    return data
  }

  private async save(data: RegistryFile): Promise<void> {
    const content = `${JSON.stringify(data, null, 2)}\n`
    if (Buffer.byteLength(content) > maxRegistryBytes) throw new WorkbenchError('unavailable')
    await mkdir(this.directory, { recursive: true, mode: 0o700 })
    const temporaryFile = path.join(this.directory, `instances-${randomUUID()}.tmp`)
    const handle = await open(temporaryFile, 'wx', 0o600)
    try {
      try {
        await handle.writeFile(content, 'utf8')
        await handle.sync()
      } finally {
        await handle.close()
      }
      await rename(temporaryFile, this.filename)
    } finally {
      await rm(temporaryFile, { force: true })
    }
  }
}
