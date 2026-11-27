import { promises as fs } from 'node:fs'
import path from 'node:path'
import { tr } from '@coworker/i18n'
import type { MemoryEngine } from '@coworker/memory'
import type { Tool } from './registry.js'

function resolveInside(root: string, targetPath: string): string {
  const base = path.resolve(root)
  const resolved = path.resolve(base, targetPath)
  if (resolved !== base && !resolved.startsWith(base + path.sep)) {
    throw new Error(`Path escapes workspace root: ${targetPath}`)
  }
  return resolved
}

export function createFileTools(workspaceRoot: string): Tool[] {
  const readFileTool: Tool = {
    definition: {
      name: 'read_file',
      description: 'Read UTF-8 text content from a file inside the workspace.',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string' } },
        required: ['path'],
      },
    },
    async execute(args) {
      const rel = String(args['path'] ?? '')
      const full = resolveInside(workspaceRoot, rel)
      return fs.readFile(full, 'utf8')
    },
  }

  const writeFileTool: Tool = {
    definition: {
      name: 'write_file',
      description: 'Write UTF-8 text content to a file inside the workspace.',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string' }, content: { type: 'string' } },
        required: ['path', 'content'],
      },
    },
    async execute(args) {
      const rel = String(args['path'] ?? '')
      const content = String(args['content'] ?? '')
      const full = resolveInside(workspaceRoot, rel)
      await fs.mkdir(path.dirname(full), { recursive: true })
      await fs.writeFile(full, content, 'utf8')
      return `Wrote ${content.length} chars to ${rel}`
    },
  }

  const listDirTool: Tool = {
    definition: {
      name: 'list_directory',
      description: 'List entries in a directory inside the workspace.',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string', default: '.' } },
      },
    },
    async execute(args) {
      const rel = String(args['path'] ?? '.')
      const full = resolveInside(workspaceRoot, rel)
      const entries = await fs.readdir(full, { withFileTypes: true })
      return entries
        .map((e) => (e.isDirectory() ? `${e.name}/` : e.name))
        .sort()
        .join('\n')
    },
  }

  const findFilesTool: Tool = {
    definition: {
      name: 'find_files',
      description:
        'Recursively find files matching a substring or glob-like pattern inside the workspace.',
      parameters: {
        type: 'object',
        properties: {
          pattern: {
            type: 'string',
            description: 'Filename substring or wildcard pattern (e.g. *.ts)',
          },
          path: { type: 'string', default: '.' },
          max_results: { type: 'integer', default: 100 },
        },
        required: ['pattern'],
      },
    },
    async execute(args) {
      const rel = String(args['path'] ?? '.')
      const pattern = String(args['pattern'] ?? '').trim()
      const maxResults =
        typeof args['max_results'] === 'number' ? Math.max(1, args['max_results']) : 100
      const base = resolveInside(workspaceRoot, rel)
      const regex = new RegExp(
        pattern
          .replace(/[.+^${}()|[\]\\]/g, '\\$&')
          .replace(/\*/g, '.*')
          .replace(/\?/g, '.'),
        'i',
      )
      const matches: string[] = []
      const walk = async (dir: string) => {
        if (matches.length >= maxResults) return
        const entries = await fs.readdir(dir, { withFileTypes: true })
        for (const e of entries) {
          if (matches.length >= maxResults) return
          if (e.name === 'node_modules' || e.name === '.git') continue
          const full = path.join(dir, e.name)
          const relPath = path.relative(workspaceRoot, full).replace(/\\/g, '/')
          if (e.isDirectory()) {
            await walk(full)
          } else if (regex.test(e.name) || regex.test(relPath)) {
            matches.push(relPath)
          }
        }
      }
      await walk(base)
      return matches.length > 0 ? matches.join('\n') : 'No matching files found.'
    },
  }

  const grepFilesTool: Tool = {
    definition: {
      name: 'grep_files',
      description: 'Search text lines matching a regex pattern across files inside the workspace.',
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string', description: 'Regular expression pattern' },
          path: { type: 'string', default: '.' },
          file_pattern: { type: 'string', description: 'Optional filename wildcard (e.g. *.ts)' },
          max_matches: { type: 'integer', default: 50 },
        },
        required: ['pattern'],
      },
    },
    async execute(args) {
      const rel = String(args['path'] ?? '.')
      const rawPattern = String(args['pattern'] ?? '')
      let re: RegExp
      try {
        re = new RegExp(rawPattern)
      } catch (err) {
        throw new Error(`Invalid regex: ${err instanceof Error ? err.message : String(err)}`, {
          cause: err,
        })
      }
      const filePat = typeof args['file_pattern'] === 'string' ? args['file_pattern'].trim() : ''
      const fileRe = filePat
        ? new RegExp(
            `^${filePat
              .replace(/[.+^${}()|[\]\\]/g, '\\$&')
              .replace(/\*/g, '.*')
              .replace(/\?/g, '.')}$`,
            'i',
          )
        : null
      const maxMatches =
        typeof args['max_matches'] === 'number' ? Math.max(1, args['max_matches']) : 50
      const base = resolveInside(workspaceRoot, rel)
      const hits: string[] = []
      const walk = async (dir: string) => {
        if (hits.length >= maxMatches) return
        const entries = await fs.readdir(dir, { withFileTypes: true })
        for (const e of entries) {
          if (hits.length >= maxMatches) return
          if (e.name === 'node_modules' || e.name === '.git') continue
          const full = path.join(dir, e.name)
          if (e.isDirectory()) {
            await walk(full)
          } else {
            if (fileRe && !fileRe.test(e.name)) continue
            try {
              const content = await fs.readFile(full, 'utf8')
              const relPath = path.relative(workspaceRoot, full).replace(/\\/g, '/')
              const lines = content.split(/\r?\n/)
              for (let i = 0; i < lines.length; i += 1) {
                if (hits.length >= maxMatches) break
                const line = lines[i] ?? ''
                if (re.test(line)) {
                  hits.push(`${relPath}:${i + 1}: ${line.slice(0, 200)}`)
                }
              }
            } catch {
              // ignore binary/unreadable files
            }
          }
        }
      }
      await walk(base)
      return hits.length > 0 ? hits.join('\n') : 'No matches found.'
    },
  }

  return [readFileTool, writeFileTool, listDirTool, findFilesTool, grepFilesTool]
}

export function createMemoryTools(memory: MemoryEngine): Tool[] {
  const queryMemoryTool: Tool = {
    definition: {
      name: 'query_memory',
      description: 'Search long-term memories by query text, optional category, and optional tags.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string' },
          category: {
            type: 'string',
            enum: ['knowledge', 'experience', 'relationship', 'task', 'general'],
          },
          tags: {
            type: 'array',
            items: { type: 'string' },
          },
          limit: { type: 'integer', default: 5, minimum: 1, maximum: 10 },
          top_k: { type: 'integer', default: 5 },
        },
        required: ['query'],
      },
    },
    async execute(args, ctx) {
      const query = String(args['query'] ?? '').trim()
      if (!query) {
        return tr('memory.query.needs_input')
      }
      const rawLimit =
        typeof args['limit'] === 'number'
          ? args['limit']
          : typeof args['top_k'] === 'number'
            ? args['top_k']
            : 5
      const topK = Math.max(1, Math.min(10, Math.trunc(rawLimit)))
      const category =
        typeof args['category'] === 'string' && args['category'].trim()
          ? args['category'].trim()
          : undefined
      const tags = Array.isArray(args['tags'])
        ? args['tags'].map((t) => String(t).trim()).filter(Boolean)
        : undefined
      const hits = await memory.search(
        {
          query,
          top_k: topK,
          ...(category ? { category } : {}),
          ...(tags && tags.length > 0 ? { tags } : {}),
        },
        ctx.signal,
      )
      if (hits.length === 0) return tr('memory.query.none')
      return hits
        .map((m, idx) => {
          const tagStr = m.tags && m.tags.length > 0 ? ` #${m.tags.join(' #')}` : ''
          return `[${idx + 1}] id=${m.id} [${m.category}]${tagStr} ${m.content}`
        })
        .join('\n')
    },
  }

  const manageMemoryTool: Tool = {
    definition: {
      name: 'manage_memory',
      description:
        'Manage long-term memory: write new memory, update existing content, associate tags, or delete.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['write', 'update', 'associate', 'delete'] },
          content: { type: 'string' },
          memory_id: { type: 'string' },
          category: {
            type: 'string',
            enum: ['knowledge', 'experience', 'relationship', 'task', 'general'],
          },
          tags: {
            type: 'array',
            items: { type: 'string' },
          },
          infer: { type: 'boolean' },
        },
        required: ['action'],
      },
    },
    async execute(args, ctx) {
      const action = String(args['action'] ?? '')
      if (action === 'write') {
        const content = String(args['content'] ?? '')
        if (!content.trim()) {
          throw new Error(tr('memory.query.write_needs_content'))
        }
        const tags = Array.isArray(args['tags'])
          ? args['tags'].map((t) => String(t).trim()).filter(Boolean)
          : undefined
        const res = await memory.write(content, {
          category:
            typeof args['category'] === 'string' && args['category'].trim()
              ? args['category'].trim()
              : 'general',
          ...(tags ? { tags } : {}),
          ...(typeof args['infer'] === 'boolean' ? { infer: args['infer'] } : {}),
          signal: ctx.signal,
        })
        if (res.status === 'empty') {
          return tr('memory.manage.not_stored')
        }
        return JSON.stringify(res)
      }
      if (action === 'update') {
        const memoryId = String(args['memory_id'] ?? '').trim()
        if (!memoryId) throw new Error(tr('memory.query.update_needs_id'))
        const content = String(args['content'] ?? '').trim()
        if (!content) throw new Error(tr('memory.query.update_needs_content'))
        const tags = Array.isArray(args['tags'])
          ? args['tags'].map((t) => String(t).trim()).filter(Boolean)
          : undefined
        const updated = await memory.update(memoryId, content, {
          ...(tags ? { tags } : {}),
          ...(typeof args['category'] === 'string' && args['category'].trim()
            ? { category: args['category'].trim() }
            : {}),
          signal: ctx.signal,
        })
        if (!updated) throw new Error(tr('memory.manage.missing', { id: memoryId }))
        return tr('memory.query.updated', { id: memoryId })
      }
      if (action === 'associate') {
        const memoryId = String(args['memory_id'] ?? '').trim()
        if (!memoryId) throw new Error(tr('memory.query.associate_needs_id'))
        const tags = Array.isArray(args['tags'])
          ? args['tags'].map((t) => String(t).trim()).filter(Boolean)
          : []
        if (tags.length === 0) throw new Error(tr('memory.query.associate_needs_tags'))
        const merged = await memory.associateTags(memoryId, tags, ctx.signal)
        if (!merged) throw new Error(tr('memory.manage.missing', { id: memoryId }))
        return tr('memory.query.associated', { tags: merged.join(', '), id: memoryId })
      }
      if (action === 'delete') {
        const memoryId = String(args['memory_id'] ?? '').trim()
        if (!memoryId) throw new Error(tr('memory.query.delete_needs_id'))
        const ok = await memory.delete(memoryId)
        return ok
          ? tr('memory.query.deleted', { id: memoryId })
          : tr('memory.manage.missing', { id: memoryId })
      }
      throw new Error(tr('tool_result.common.unknown_action', { action }))
    },
  }

  return [queryMemoryTool, manageMemoryTool]
}
