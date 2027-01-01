import { createReadStream, promises as fs, realpathSync, type Stats } from 'node:fs'
import path from 'node:path'
import { tr } from '@coworker/i18n'
import type { Tool } from './registry.js'

const IS_WINDOWS = process.platform === 'win32'
const READ_FILE_CHAR_LIMIT = 5_000
const READ_FILE_CHAR_MAX = 10_000
const GREP_OUTPUT_LIMIT = 3_000
const IGNORED_DIR_NAMES = new Set(['node_modules', '.git'])

export interface FileToolsOptions {
  /**
   * Extra absolute directories the file tools may read and write besides the
   * workspace, for example the runtime data directory where screenshots,
   * attachments and memory snapshots are stored. Relative paths still resolve
   * against the workspace root.
   */
  extraRoots?: string[]
  /**
   * Treat `workspaceRoot` as the base for relative paths instead of a hard
   * boundary. Absolute paths and `..` may then leave it. Sprites use this so
   * their suggested working directory is guidance, not an access limit.
   */
  allowOutsideWorkspace?: boolean
  /** Threshold overrides, mainly so tests can exercise the limits cheaply. */
  limits?: { findMaxScan?: number }
  /**
   * Places `write_file` must not touch, however reachable they are: a runtime
   * that shares the host's workspace keeps out of the host's private state
   * this way. Reads stay allowed.
   */
  writeDenied?: FileWriteDenial[]
}

/** A file or directory `write_file` refuses, with the reason shown to the model. */
export interface FileWriteDenial {
  path: string
  /** A directory inside `path` that stays writable, e.g. the runtime's own. */
  except?: string
  hint: string
}

function intArg(value: unknown, fallback: number): number {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value)
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) return Math.trunc(parsed)
  }
  return fallback
}

function boolArg(value: unknown): boolean {
  return value === true || value === 'true'
}

function strArg(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

/** Windows paths are case-insensitive; other platforms compare exactly. */
function comparablePath(fullPath: string): string {
  return IS_WINDOWS ? fullPath.toLowerCase() : fullPath
}

function isUnder(candidate: string, base: string): boolean {
  if (candidate === base) return true
  const prefix = base.endsWith(path.sep) ? base : base + path.sep
  return candidate.startsWith(prefix)
}

/**
 * Real path of `fullPath`, resolving symlinks and canonical casing. When the
 * path (or a trailing segment of it) does not exist yet, the deepest existing
 * ancestor is resolved and the missing tail is appended, so the result is safe
 * to create or write to.
 */
function canonicalPath(fullPath: string): { path: string; existed: boolean } {
  let current = path.resolve(fullPath)
  const trailing: string[] = []
  for (;;) {
    try {
      const real = realpathSync.native(current)
      return {
        path: trailing.length > 0 ? path.join(real, ...trailing) : real,
        existed: trailing.length === 0,
      }
    } catch {
      const parent = path.dirname(current)
      if (parent === current) {
        return {
          path: trailing.length > 0 ? path.join(current, ...trailing) : current,
          existed: false,
        }
      }
      trailing.unshift(path.basename(current))
      current = parent
    }
  }
}

/**
 * Confines file operations to a set of allowed roots. Paths are checked after
 * resolving symlinks and canonical casing, so neither `..` segments nor links
 * can escape unless outside-workspace access is explicitly enabled for an
 * advisory workspace. A lowercase drive letter on Windows is not mistaken for
 * an escape.
 */
export class RootResolver {
  private readonly roots: string[]
  private readonly knownRoots = new Map<string, string>()
  private readonly writeDenied: FileWriteDenial[]
  private readonly allowOutsideWorkspace: boolean

  constructor(roots: string[], writeDenied: FileWriteDenial[] = [], allowOutsideWorkspace = false) {
    this.roots = roots.map((root) => path.resolve(root))
    this.writeDenied = writeDenied
    this.allowOutsideWorkspace = allowOutsideWorkspace
  }

  private rootKey(root: string): string {
    const known = this.knownRoots.get(root)
    if (known !== undefined) return known
    const { path: canonical, existed } = canonicalPath(root)
    // A root that does not exist yet is re-resolved once it has been created.
    if (existed) this.knownRoots.set(root, comparablePath(canonical))
    return comparablePath(canonical)
  }

  /** Returns the canonical path to use for the file operation. */
  resolve(targetPath: string): string {
    const workspace = this.roots[0]
    if (workspace === undefined) {
      throw new Error(tr('tool_result.file.path_outside', { path: targetPath }))
    }
    const canonical = canonicalPath(path.resolve(workspace, targetPath)).path
    if (this.allowOutsideWorkspace) return canonical
    const candidate = comparablePath(canonical)
    if (this.roots.some((root) => isUnder(candidate, this.rootKey(root)))) {
      return canonical
    }
    throw new Error(tr('tool_result.file.path_outside', { path: targetPath }))
  }

  /** Like `resolve`, for a write: a denied place is refused with its hint. */
  resolveWrite(targetPath: string): string {
    const canonical = this.resolve(targetPath)
    const candidate = comparablePath(canonical)
    for (const denial of this.writeDenied) {
      if (!isUnder(candidate, this.rootKey(denial.path))) continue
      if (denial.except && isUnder(candidate, this.rootKey(denial.except))) continue
      throw new Error(tr('tool_result.file.write_denied', { path: targetPath, hint: denial.hint }))
    }
    return canonical
  }
}

function splitLinesKeepEnds(text: string): string[] {
  return text.match(/[^\r\n]*(?:\r\n|\r|\n)|[^\r\n]+$/g) ?? []
}

/** Lines without their terminators, like Python's `str.splitlines()`. */
function splitLogicalLines(text: string): string[] {
  if (text === '') return []
  const lines = text.split(/\r\n|\r|\n/)
  // A trailing terminator ends the last line instead of starting an empty one.
  if (lines.length > 1 && lines.at(-1) === '') lines.pop()
  return lines
}

function countOccurrences(text: string, needle: string): number {
  let count = 0
  let index = text.indexOf(needle)
  while (index !== -1) {
    count += 1
    index = text.indexOf(needle, index + needle.length)
  }
  return count
}

/**
 * Compiles a filename glob (`*`, `?`, `[seq]`) into an anchored regular
 * expression, like Python's `fnmatch.fnmatch`.
 */
function globToRegExp(glob: string): RegExp {
  let source = ''
  for (let i = 0; i < glob.length; i += 1) {
    const char = glob[i]!
    if (char === '*') {
      while (glob[i + 1] === '*') i += 1
      source += '.*'
    } else if (char === '?') {
      source += '.'
    } else if (char === '[') {
      const close = glob.indexOf(']', i + 1)
      if (close === -1) {
        source += '\\['
      } else {
        let charClass = glob.slice(i + 1, close).replace(/\\/g, '\\\\')
        if (charClass.startsWith('!')) charClass = `^${charClass.slice(1)}`
        source += `[${charClass}]`
        i = close
      }
    } else {
      source += char.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    }
  }
  try {
    return new RegExp(`^${source}$`, 'i')
  } catch {
    return new RegExp(`^${glob.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i')
  }
}

function isIgnoredWalkDir(parentDir: string, entryName: string): boolean {
  if (IGNORED_DIR_NAMES.has(entryName)) return true
  const parent = IS_WINDOWS ? path.basename(parentDir).toLowerCase() : path.basename(parentDir)
  const child = IS_WINDOWS ? entryName.toLowerCase() : entryName
  return parent === '.coworker' && child === 'tool_script'
}

/**
 * Recursively walks regular files under `root`, skipping `node_modules`,
 * `.git`, `.coworker/tool_script` runtime spill bundles (unless targeted
 * directly), and directories that cannot be read. Symlinks are only followed
 * to regular files whose real location stays inside `root`; linked directories
 * are never descended into. A callback returning `'stop'` ends the walk.
 */
async function walkFiles(
  root: string,
  dir: string,
  onFile: (fullPath: string, name: string) => Promise<'stop' | void>,
): Promise<boolean> {
  let entries
  try {
    entries = await fs.readdir(dir, { withFileTypes: true })
  } catch {
    return false
  }
  const rootKey = comparablePath(canonicalPath(root).path)
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (isIgnoredWalkDir(dir, entry.name)) continue
      if (await walkFiles(root, fullPath, onFile)) return true
      continue
    }
    if (entry.isSymbolicLink()) {
      const real = comparablePath(canonicalPath(fullPath).path)
      const isRegularFile = await fs.stat(fullPath).then(
        (stat) => stat.isFile(),
        () => false,
      )
      if (!isRegularFile || !isUnder(real, rootKey)) continue
    }
    if ((await onFile(fullPath, entry.name)) === 'stop') return true
  }
  return false
}

function formatSize(size: number): string {
  if (size < 1024) return `${size}B`
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)}KB`
  return `${(size / 1024 / 1024).toFixed(1)}MB`
}

async function statOrNull(fullPath: string): Promise<Stats | null> {
  try {
    return await fs.stat(fullPath)
  } catch {
    return null
  }
}

/**
 * Character paging without materializing the whole file. UTF-8 decoding is
 * handled by the stream, and counts stay in UTF-16 code units so offsets match
 * `String.prototype.slice`; the scan still reaches EOF to report the total.
 */
async function readCharPage(
  filePath: string,
  requestedStart: number,
  limit: number,
): Promise<{ chunk: string; start: number; total: number }> {
  let total = 0
  let chunk = ''
  for await (const part of createReadStream(filePath, { encoding: 'utf8' })) {
    const text = typeof part === 'string' ? part : part.toString('utf8')
    const partStart = total
    total += text.length
    if (chunk.length >= limit || partStart + text.length <= requestedStart) continue
    const from = Math.max(0, requestedStart - partStart)
    chunk += text.slice(from, from + (limit - chunk.length))
  }
  return { chunk, start: Math.min(requestedStart, total), total }
}

/**
 * File tools (`read_file`, `write_file`, `list_directory`, `find_files`,
 * `grep_files`) aligned with Python's `tools/file_tools.py`.
 *
 * By default every path must stay inside `workspaceRoot` or one of
 * `options.extraRoots`; `allowOutsideWorkspace` makes the workspace an
 * advisory base for runtimes whose path boundary is prompt guidance only.
 */
export function createFileTools(workspaceRoot: string, options: FileToolsOptions = {}): Tool[] {
  const limits = { findMaxScan: 50_000, ...options.limits }
  const resolver = new RootResolver(
    [workspaceRoot, ...(options.extraRoots ?? [])],
    options.writeDenied ?? [],
    options.allowOutsideWorkspace ?? false,
  )

  // Serializes writes (in particular patch mode's read-modify-write) so two
  // write_file calls never interleave, like Python's asyncio.Lock.
  let writeLock: Promise<void> = Promise.resolve()
  const withWriteLock = <T>(task: () => Promise<T>): Promise<T> => {
    const run = writeLock.then(task, task)
    writeLock = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  const readFileTool: Tool = {
    concurrencySafe: true,
    definition: {
      name: 'read_file',
      activityKind: 'explore',
      description: 'Read UTF-8 text content from a file inside the workspace.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          offset: { type: 'integer' },
          limit: { type: 'integer' },
          char_offset: { type: 'integer' },
          char_limit: { type: 'integer' },
        },
        required: ['path'],
      },
    },
    async execute(args) {
      const full = resolver.resolve(strArg(args['path']))
      if (args['char_offset'] !== undefined || args['char_limit'] !== undefined) {
        const requestedStart = Math.max(0, intArg(args['char_offset'], 0))
        const requested = intArg(args['char_limit'], READ_FILE_CHAR_LIMIT)
        const limit = Math.max(
          1,
          Math.min(requested > 0 ? requested : READ_FILE_CHAR_LIMIT, READ_FILE_CHAR_MAX),
        )
        const { chunk, start, total } = await readCharPage(full, requestedStart, limit)
        const end = start + chunk.length
        if (start === 0 && end >= total) return chunk
        const notice = tr('tool_result.file.read_chars', { start, end, total })
        const next =
          end < total ? ` ${tr('tool_result.file.read_chars_next', { offset: end })}` : ''
        return `${notice}${next}\n${chunk}`
      }
      const text = await fs.readFile(full, 'utf8')
      const lines = splitLinesKeepEnds(text)
      const start = Math.max(0, intArg(args['offset'], 1) - 1)
      const limit = intArg(args['limit'], 0)
      const end = limit > 0 ? start + limit : lines.length
      const chunk = lines.slice(start, end).join('')
      if (chunk.length > READ_FILE_CHAR_LIMIT) {
        const rest = chunk.slice(READ_FILE_CHAR_LIMIT)
        const shown = end - start - (rest.match(/\n/g)?.length ?? 0)
        return `${chunk.slice(0, READ_FILE_CHAR_LIMIT)}\n\n${tr('tool_result.file.read_truncated', { total: lines.length, shown })}`
      }
      return chunk
    },
  }

  const writeFileTool: Tool = {
    definition: {
      name: 'write_file',
      activityKind: 'explore',
      description: 'Write UTF-8 text content to a file inside the workspace.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          content: { type: 'string' },
          append: { type: 'boolean' },
          old_string: { type: 'string' },
          new_string: { type: 'string' },
          replace_all: { type: 'boolean' },
        },
        required: ['path'],
      },
    },
    async execute(args) {
      const target = strArg(args['path'])
      const full = resolver.resolveWrite(target)
      for (const name of ['old_string', 'new_string']) {
        const value = args[name]
        if (value !== undefined && value !== null && typeof value !== 'string') {
          throw new Error(tr('tool_result.file.invalid_argument', { name }))
        }
      }
      const rawContent = args['content']
      if (rawContent !== undefined && rawContent !== null && typeof rawContent !== 'string') {
        throw new Error(tr('tool_result.file.content_not_string'))
      }
      const rawOld = args['old_string']
      const rawNew = args['new_string']

      return withWriteLock(async () => {
        // Patch mode replaces an exact snippet instead of rewriting the whole file.
        if (typeof rawOld === 'string') {
          if (typeof rawNew !== 'string') {
            throw new Error(tr('tool_result.file.patch_needs_new'))
          }
          if (!rawOld) {
            throw new Error(tr('tool_result.file.patch_empty_old'))
          }
          const text = await fs.readFile(full, 'utf8')
          const count = countOccurrences(text, rawOld)
          if (count === 0) throw new Error(tr('tool_result.file.patch_not_found'))
          const replaceAll = boolArg(args['replace_all'])
          if (count > 1 && !replaceAll) {
            throw new Error(tr('tool_result.file.patch_ambiguous', { count }))
          }
          const next = replaceAll
            ? text.split(rawOld).join(rawNew)
            : text.replace(rawOld, () => rawNew)
          await fs.writeFile(full, next, 'utf8')
          return tr('tool_result.file.replaced', { count: replaceAll ? count : 1, path: target })
        }

        // Full write: a missing or unusable `content` must never truncate a file.
        if (typeof rawContent !== 'string') {
          throw new Error(tr('tool_result.file.needs_content'))
        }
        await fs.mkdir(path.dirname(full), { recursive: true })
        if (boolArg(args['append'])) {
          await fs.appendFile(full, rawContent, 'utf8')
        } else {
          await fs.writeFile(full, rawContent, 'utf8')
        }
        return tr('tool_result.file.written', { path: target })
      })
    },
  }

  const listDirTool: Tool = {
    concurrencySafe: true,
    definition: {
      name: 'list_directory',
      activityKind: 'explore',
      description: 'List entries in a directory inside the workspace.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', default: '.' },
          show_hidden: { type: 'boolean', default: false },
        },
        required: [],
      },
    },
    async execute(args) {
      const target = strArg(args['path']) || '.'
      const full = resolver.resolve(target)
      const stat = await statOrNull(full)
      if (!stat) throw new Error(tr('tool_result.file.path_missing', { path: target }))
      if (!stat.isDirectory()) {
        throw new Error(tr('tool_result.file.not_directory', { path: target }))
      }
      const showHidden = boolArg(args['show_hidden'])
      const entries = await fs.readdir(full, { withFileTypes: true })
      const listed = await Promise.all(
        entries.map(async (entry) => ({
          entry,
          // Follow links like Python's Path.is_file(), treating an unreadable entry as a file.
          isFile: await fs.stat(path.join(full, entry.name)).then(
            (s) => !s.isDirectory(),
            () => true,
          ),
        })),
      )
      listed.sort(
        (a, b) =>
          Number(a.isFile) - Number(b.isFile) ||
          (a.entry.name.toLowerCase() < b.entry.name.toLowerCase() ? -1 : 1),
      )
      const lines = [tr('tool_result.file.directory', { path: full }), '']
      for (const { entry, isFile } of listed) {
        if (!showHidden && entry.name.startsWith('.')) continue
        if (!isFile) {
          lines.push(tr('tool_result.file.directory_entry', { name: entry.name }))
          continue
        }
        const fileStat = await statOrNull(path.join(full, entry.name))
        if (!fileStat) {
          lines.push(`[?]     ${entry.name}`)
          continue
        }
        lines.push(
          tr('tool_result.file.file_entry', {
            name: entry.name,
            size: formatSize(fileStat.size),
          }),
        )
      }
      return lines.join('\n')
    },
  }

  const findFilesTool: Tool = {
    concurrencySafe: true,
    definition: {
      name: 'find_files',
      activityKind: 'explore',
      description: 'Find files by filename glob pattern inside the workspace.',
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string' },
          root: { type: 'string', default: '.' },
          max_results: { type: 'integer', default: 50 },
        },
        required: ['pattern'],
      },
    },
    async execute(args) {
      const pattern = strArg(args['pattern']).trim()
      const rootArg = strArg(args['root']) || strArg(args['path']) || '.'
      const maxResults = Math.max(1, intArg(args['max_results'], 50))
      const full = resolver.resolve(rootArg)
      const stat = await statOrNull(full)
      if (!stat || !stat.isDirectory()) {
        throw new Error(tr('tool_result.file.root_missing', { path: rootArg }))
      }
      // A pattern containing a path separator (e.g. `**/*.json`) only names the file.
      const namePattern = /[/\\]/.test(pattern)
        ? (pattern.split(/[/\\]/).pop() ?? pattern)
        : pattern
      const regex = globToRegExp(namePattern)
      const results: string[] = []
      // Held in an object: the walk callback below assigns the stop reason.
      const state: { scanned: number; stopReason: 'results' | 'scan' | '' } = {
        scanned: 0,
        stopReason: '',
      }
      await walkFiles(full, full, async (fullPath, name) => {
        state.scanned += 1
        if (state.scanned >= limits.findMaxScan) {
          state.stopReason = 'scan'
          return 'stop'
        }
        if (!regex.test(name)) return undefined
        results.push(path.relative(full, fullPath).replace(/\\/g, '/'))
        if (results.length >= maxResults) {
          state.stopReason = 'results'
          return 'stop'
        }
        return undefined
      })
      if (results.length === 0) {
        return tr('tool_result.file.find_none', { pattern })
      }
      const lines = [
        tr('tool_result.file.find_header', { root: full, pattern, count: results.length }),
        ...results.sort(),
      ]
      if (state.stopReason === 'results') {
        lines.push(tr('tool_result.file.result_limit', { limit: maxResults }))
      } else if (state.stopReason === 'scan') {
        lines.push(tr('tool_result.file.scan_limit', { limit: limits.findMaxScan }))
      }
      return lines.join('\n')
    },
  }

  const grepFilesTool: Tool = {
    concurrencySafe: true,
    definition: {
      name: 'grep_files',
      activityKind: 'explore',
      description: 'Search text lines matching a regex pattern across files inside the workspace.',
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string' },
          path: { type: 'string', default: '.' },
          file_pattern: { type: 'string', default: '*' },
          ignore_case: { type: 'boolean', default: false },
          context_lines: { type: 'integer', default: 0, minimum: 0 },
          max_matches: { type: 'integer', default: 50 },
        },
        required: ['pattern'],
      },
    },
    async execute(args) {
      const pattern = strArg(args['pattern'])
      let regex: RegExp
      try {
        regex = new RegExp(pattern, boolArg(args['ignore_case']) ? 'i' : '')
      } catch (err) {
        throw new Error(
          tr('tool_result.file.regex_error', {
            error: err instanceof Error ? err.message : String(err),
          }),
          { cause: err },
        )
      }
      const target = strArg(args['path']) || '.'
      const full = resolver.resolve(target)
      const stat = await statOrNull(full)
      if (!stat) throw new Error(tr('tool_result.file.path_missing', { path: target }))
      const fileRegex = globToRegExp(strArg(args['file_pattern']).trim() || '*')
      const contextLines = Math.max(0, intArg(args['context_lines'], 0))
      const maxMatches = Math.max(1, intArg(args['max_matches'], 50))
      const isDir = stat.isDirectory()

      const hits: string[] = []
      let total = 0
      let outputChars = 0
      let outputTruncated = false

      const searchFile = async (fullPath: string, name: string): Promise<void> => {
        let text: string
        try {
          text = await fs.readFile(fullPath, 'utf8')
        } catch {
          return
        }
        const lines = splitLogicalLines(text)
        const rel = isDir ? path.relative(full, fullPath).replace(/\\/g, '/') : name
        let i = 0
        while (i < lines.length) {
          if (!regex.test(lines[i] ?? '')) {
            i += 1
            continue
          }
          const start = Math.max(0, i - contextLines)
          const end = Math.min(lines.length, i + contextLines + 1)
          const chunk: string[] = []
          for (let j = start; j < end; j += 1) {
            chunk.push(`${rel}:${j + 1}${j === i ? '>' : ' '} ${lines[j] ?? ''}`)
          }
          if (contextLines > 0) chunk.push('--')
          const chunkChars = chunk.reduce((sum, line) => sum + line.length + 1, 0)
          if (outputChars + chunkChars > GREP_OUTPUT_LIMIT) {
            outputTruncated = true
            if (outputChars === 0 && chunk[0] !== undefined) {
              // The first match alone exceeds the limit: return it truncated, not nothing.
              hits.push(chunk[0].slice(0, GREP_OUTPUT_LIMIT))
              total += 1
            }
            break
          }
          hits.push(...chunk)
          outputChars += chunkChars
          total += 1
          if (total >= maxMatches) break
          // Skip past the context lines so overlapping matches are not reported twice.
          i = end
        }
      }

      const shouldStop = (): 'stop' | undefined =>
        total >= maxMatches || outputTruncated ? 'stop' : undefined

      if (!isDir) {
        await searchFile(full, path.basename(full))
      } else {
        await walkFiles(full, full, async (fullPath, name) => {
          if (!fileRegex.test(name)) return undefined
          await searchFile(fullPath, name)
          return shouldStop()
        })
      }

      if (hits.length === 0) {
        return tr('tool_result.file.grep_none', { pattern })
      }
      let header = tr('tool_result.file.grep_header', { pattern, count: total })
      if (outputTruncated) {
        header += tr('tool_result.file.grep_output_limit', { limit: GREP_OUTPUT_LIMIT })
      } else if (total >= maxMatches) {
        header += tr('tool_result.file.grep_match_limit', { limit: maxMatches })
      }
      return [header, '', ...hits].join('\n')
    },
  }

  return [readFileTool, writeFileTool, listDirTool, findFilesTool, grepFilesTool]
}

// The memory tools live in memoryTools.ts; re-exported here because callers import them from this module.
export { createMemoryTools, type MemoryToolsOptions } from './memoryTools.js'
