import { promises as fs } from 'node:fs'
import path from 'node:path'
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

  return [readFileTool, writeFileTool, listDirTool]
}

export function createMemoryTools(memory: MemoryEngine): Tool[] {
  const queryMemoryTool: Tool = {
    definition: {
      name: 'query_memory',
      description: 'Search long-term memories by query text.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string' },
          top_k: { type: 'integer', default: 5 },
        },
        required: ['query'],
      },
    },
    async execute(args, ctx) {
      const query = String(args['query'] ?? '')
      const topK = typeof args['top_k'] === 'number' ? args['top_k'] : 5
      const hits = await memory.search({ query, top_k: topK }, ctx.signal)
      if (hits.length === 0) return 'No matching memories found.'
      return hits.map((m) => `[${m.id}] (${m.category}) ${m.content}`).join('\n')
    },
  }

  const manageMemoryTool: Tool = {
    definition: {
      name: 'manage_memory',
      description: 'Store or delete a long-term memory entry.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['write', 'delete'] },
          content: { type: 'string' },
          category: { type: 'string' },
          memory_id: { type: 'string' },
        },
        required: ['action'],
      },
    },
    async execute(args, ctx) {
      const action = String(args['action'] ?? '')
      if (action === 'write') {
        const res = await memory.write(String(args['content'] ?? ''), {
          category: typeof args['category'] === 'string' ? args['category'] : 'general',
          signal: ctx.signal,
        })
        return JSON.stringify(res)
      }
      if (action === 'delete') {
        const ok = await memory.delete(String(args['memory_id'] ?? ''))
        return ok ? 'deleted' : 'not_found'
      }
      throw new Error(`Unsupported action: ${action}`)
    },
  }

  return [queryMemoryTool, manageMemoryTool]
}
