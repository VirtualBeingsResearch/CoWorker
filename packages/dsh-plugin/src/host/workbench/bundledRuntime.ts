import { constants } from 'node:fs'
import { cp, link, lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink } from 'node:fs/promises'
import path from 'node:path'
import { record, WorkbenchError } from './contracts.js'

const manifestName = 'coworker-runtime.json'
const cli = path.join('dist', 'cli.js')
const maxManifestBytes = 2 * 1024 * 1024

function relativePath(value: unknown): string {
  if (typeof value !== 'string' || !value || value.length > 2048)
    throw new Error('Invalid runtime path')
  const parts = value.split('/')
  if (
    parts.some(
      (part) =>
        !part ||
        /[. ]$/.test(part) ||
        /[<>:"\\|?*]/.test(part) ||
        /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i.test(part) ||
        [...part].some((char) => char < ' ' || char === '\x7f'),
    )
  ) {
    throw new Error('Invalid runtime path')
  }
  if (parts[0] !== 'node_modules' || parts.length < 2) throw new Error('Invalid runtime path')
  return path.join(...parts)
}

async function readManifest(directory: string) {
  const file = path.join(directory, manifestName)
  const info = await lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
  })
  if (!info) return
  if (!info.isFile() || info.size > maxManifestBytes) throw new Error('Invalid runtime manifest')
  const data: unknown = JSON.parse(await readFile(file, 'utf8'))
  if (
    !record(data) ||
    data.version !== 1 ||
    typeof data.id !== 'string' ||
    !/^[a-f0-9]{64}$/.test(data.id) ||
    !Array.isArray(data.links) ||
    data.links.length > 8192
  ) {
    throw new Error('Invalid runtime manifest')
  }
  const names = new Set<string>()
  const links = (data.links as unknown[]).map((entry) => {
    if (!record(entry) || (entry.type !== 'directory' && entry.type !== 'file')) {
      throw new Error('Invalid runtime link')
    }
    const name = relativePath(entry.path)
    const key = process.platform === 'win32' ? name.toLowerCase() : name
    if (names.has(key)) throw new Error('Duplicate runtime link')
    names.add(key)
    return { name, target: relativePath(entry.target), directory: entry.type === 'directory' }
  })
  return { id: data.id, links }
}

/** The prepared tree is shared by local children until the Workbench closes. */
export class BundledRuntime {
  private current?: Promise<string>
  private directory?: string

  constructor(
    private readonly profileDirectory: string,
    private readonly pluginPackageDir?: string,
  ) {}

  async prepare(entry: string): Promise<string> {
    if (!this.pluginPackageDir) return entry
    try {
      const root = await realpath(path.join(this.pluginPackageDir, 'runtime')).catch(
        (error: NodeJS.ErrnoException) => {
          if (error.code !== 'ENOENT') throw error
        },
      )
      if (!root || path.relative(path.join(root, cli), entry)) return entry
      if (!this.current) {
        const ready = this.materialize(root, entry)
        this.current = ready
        void ready.catch(() => {
          if (this.current === ready) this.current = undefined
        })
      }
      return await this.current
    } catch {
      throw new WorkbenchError('local_start_failed')
    }
  }

  private async materialize(source: string, entry: string): Promise<string> {
    const manifest = await readManifest(source)
    if (!manifest) return entry
    const parent = path.join(this.profileDirectory, 'coworker-workbench')
    await mkdir(parent, { recursive: true, mode: 0o700 })
    const directory = await mkdtemp(path.join(parent, `runtime-${manifest.id.slice(0, 12)}-`))
    this.directory = directory
    try {
      await cp(source, directory, {
        recursive: true,
        mode: constants.COPYFILE_FICLONE,
        filter: async (file) => {
          const info = await lstat(file)
          if (!info.isFile() && !info.isDirectory()) throw new Error('Unexpected runtime file')
          return true
        },
      })
      // Check the whole graph while the copied tree still has no links.
      for (const { name, target, directory: isDirectory } of manifest.links) {
        await mkdir(path.dirname(path.join(directory, name)), { recursive: true })
        const dest = await lstat(path.join(directory, target))
        if (isDirectory ? !dest.isDirectory() : !dest.isFile()) {
          throw new Error('Invalid runtime link destination')
        }
      }
      for (const { name, target, directory: isDirectory } of manifest.links) {
        const destination = path.join(directory, name)
        const source = path.join(directory, target)
        if (isDirectory) {
          if (process.platform === 'win32') await symlink(source, destination, 'junction')
          else await symlink(path.relative(path.dirname(destination), source), destination, 'dir')
        } else {
          await link(source, destination)
        }
      }
      return path.join(directory, cli)
    } catch (error) {
      await this.cleanup()
      throw error
    }
  }

  private async cleanup() {
    const directory = this.directory
    if (!directory) return
    await rm(directory, { recursive: true, force: true, maxRetries: 3 })
    this.directory = undefined
  }

  async close(): Promise<void> {
    await this.current?.catch(() => undefined)
    this.current = undefined
    await this.cleanup()
  }
}
