import { trServiceHost as tr } from './i18n.js'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { HostedServiceSpec } from './types.js'

const SLUG_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,47}[a-z0-9])?$/u
const RESERVED_SLUGS = new Set(['admin', 'api', 'assets', 'apps', 'health', 'status', 'www'])

export function validateSlug(slug: string): void {
  if (!SLUG_PATTERN.test(slug) || RESERVED_SLUGS.has(slug)) {
    throw new Error(tr('service_host.error.slug_invalid'))
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

function decodeSpecs(value: unknown): HostedServiceSpec[] {
  if (!Array.isArray(value)) throw new Error(tr('service_host.error.store_array'))
  const slugs = new Set<string>()
  return value.map((item) => {
    if (!isRecord(item)) throw new Error(tr('service_host.error.store_entry'))
    const slug = String(item['slug'] ?? '')
    validateSlug(slug)
    if (slugs.has(slug)) throw new Error(tr('service_host.error.store_duplicate', { slug }))
    slugs.add(slug)
    if (
      typeof item['name'] !== 'string' ||
      !['static', 'managed', 'external'].includes(String(item['mode'])) ||
      !['public', 'authenticated', 'admin', 'local_only'].includes(String(item['access'])) ||
      typeof item['enabled'] !== 'boolean' ||
      typeof item['stripPrefix'] !== 'boolean' ||
      typeof item['createdAt'] !== 'string' ||
      typeof item['updatedAt'] !== 'string'
    ) {
      throw new Error(tr('service_host.error.store_malformed', { slug }))
    }
    return item as unknown as HostedServiceSpec
  })
}

export class HostedServiceStore {
  private readonly services = new Map<string, HostedServiceSpec>()
  private readonly filePath: string
  private writeQueue: Promise<void> = Promise.resolve()
  private mutationQueue: Promise<unknown> = Promise.resolve()

  exclusive<T>(task: () => Promise<T>): Promise<T> {
    const operation = this.mutationQueue.then(task)
    this.mutationQueue = operation.catch(() => {})
    return operation
  }

  private constructor(filePath: string) {
    this.filePath = filePath
  }

  static async open(filePath: string): Promise<HostedServiceStore> {
    const store = new HostedServiceStore(filePath)
    await mkdir(path.dirname(filePath), { recursive: true })
    try {
      const raw = await readFile(filePath, 'utf8')
      for (const spec of decodeSpecs(JSON.parse(raw) as unknown))
        store.services.set(spec.slug, spec)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    return store
  }

  list(): HostedServiceSpec[] {
    return [...this.services.values()].sort((a, b) => a.slug.localeCompare(b.slug))
  }

  get(slug: string): HostedServiceSpec | null {
    return this.services.get(slug) ?? null
  }

  async put(input: Omit<HostedServiceSpec, 'createdAt' | 'updatedAt'>): Promise<HostedServiceSpec> {
    validateSlug(input.slug)
    const previous = this.services.get(input.slug)
    const now = new Date().toISOString()
    const spec: HostedServiceSpec = {
      ...input,
      createdAt: previous?.createdAt ?? now,
      updatedAt: now,
    }
    this.services.set(spec.slug, spec)
    try {
      await this.persist()
    } catch (error) {
      if (previous) this.services.set(previous.slug, previous)
      else this.services.delete(spec.slug)
      throw error
    }
    return spec
  }

  async delete(slug: string): Promise<boolean> {
    const previous = this.services.get(slug)
    if (!previous) return false
    this.services.delete(slug)
    try {
      await this.persist()
    } catch (error) {
      this.services.set(slug, previous)
      throw error
    }
    return true
  }

  private persist(): Promise<void> {
    const operation = this.writeQueue.then(async () => {
      const tempPath = `${this.filePath}.${process.pid}.${Date.now()}.tmp`
      await writeFile(tempPath, `${JSON.stringify(this.list(), null, 2)}\n`, { mode: 0o600 })
      await rename(tempPath, this.filePath)
    })
    this.writeQueue = operation.catch(() => {})
    return operation
  }
}
