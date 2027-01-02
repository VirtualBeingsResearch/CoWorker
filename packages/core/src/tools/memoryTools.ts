import { randomBytes } from 'node:crypto'
import { mkdirSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import type { MemoryRecord } from '@coworker/contracts'
import { tr } from '@coworker/i18n'
import {
  isSameMemoryUser,
  isSpriteMemoryOwner,
  MAIN_MEMORY_OWNER,
  normalizeRelations,
  SHARED_MEMORY_OWNER,
  SPRITE_ID_PATTERN,
  type GraphEdge,
  type MemoryAccess,
  type ResolvedMemoryRelation,
} from '@coworker/memory'
import type { Brain } from '../brain.js'
import type { MemoryTreeNode } from '../context/memoryTree.js'
import type { ShortTermMemory } from '../context/shortTerm.js'
import { getLogger } from '../logger.js'
import { PAGE_CHAR_LIMIT, paginateText } from './paginate.js'
import type { Tool, ToolExecuteOutput } from './registry.js'

const log = getLogger('core.tools.memory')

const QUERY_MEMORY_MAX_RESULTS = 10
const COMPACT_TEXT_LIMIT = 320
const FOLD_PREVIEW_LIMIT = 800
const SNAPSHOT_TTL_MS = 30 * 60 * 1000
const SNAPSHOT_MAX_FILES = 100
const SNAPSHOT_LINE_CHARS = 500
/** Parameter names of the pre-time-window query_memory that are no longer supported. */
const LEGACY_QUERY_ARGS = ['node', 'in_tree', 'offset', 'as_summary']

export interface MemoryToolsOptions {
  /** Short-term memory whose tree summaries feed time-window recall. */
  shortTerm?: ShortTermMemory | null
  /** Produces the focused summary of a time window; without it the raw summaries are returned. */
  brain?: Brain | null
  /**
   * Where full result snapshots are written for `read_file` to page through.
   * Defaults to `memory/query-memory` under the runtime data directory.
   */
  snapshotDir?: string
}

type Section = [name: string, content: string]
type SnapshotRange = [name: string, start: number, end: number]

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function strArg(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function intArg(value: unknown, fallback: number): number {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value)
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) return Math.trunc(parsed)
  }
  return fallback
}

/** Collapses whitespace and shortens to `limit` characters with an ellipsis. */
function compactText(text: string, limit = COMPACT_TEXT_LIMIT): string {
  const flat = text.split(/\s+/).join(' ').trim()
  return flat.length <= limit ? flat : `${flat.slice(0, limit - 1)}…`
}

/**
 * Canonical namespace named by `owner` (or by a `scope` shorthand). An absent
 * namespace means the main line's default behavior was requested.
 */
function resolveMemoryOwner(args: Record<string, unknown>): { owner?: string } | { error: string } {
  const ownerRaw = strArg(args['owner'])
  const scopeRaw = strArg(args['scope']).toLowerCase()
  if (ownerRaw) {
    const owner = canonicalMemoryOwner(ownerRaw)
    if (!owner) return { error: tr('memory.owner.invalid', { owner: ownerRaw }) }
    return { owner }
  }
  if (!scopeRaw) return {}
  if (scopeRaw === 'main') return { owner: MAIN_MEMORY_OWNER }
  if (scopeRaw === 'shared') return { owner: SHARED_MEMORY_OWNER }
  if (scopeRaw === 'sprite') return { error: tr('memory.owner.sprite_required') }
  return { error: tr('memory.owner.invalid_scope', { scope: scopeRaw }) }
}

function canonicalMemoryOwner(raw: string): string | null {
  const text = raw.trim()
  if (!text) return null
  if (text === 'main' || text === MAIN_MEMORY_OWNER || text === 'coworker') {
    return MAIN_MEMORY_OWNER
  }
  if (text === SHARED_MEMORY_OWNER) return SHARED_MEMORY_OWNER
  if (isSpriteMemoryOwner(text) && SPRITE_ID_PATTERN.test(text.slice('sprite:'.length))) {
    return text
  }
  return null
}

/**
 * Parses an ISO timestamp (or `YYYY-MM-DD HH:MM:SS`). A bare date means local
 * midnight, a time without a zone means local time, like Python's `fromisoformat`.
 */
function parseIsoTime(value: string): Date | null {
  const text = value.trim()
  if (!text) return null
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text)
  if (dateOnly) {
    const parsed = new Date(Number(dateOnly[1]), Number(dateOnly[2]) - 1, Number(dateOnly[3]))
    return Number.isNaN(parsed.getTime()) ? null : parsed
  }
  const parsed = new Date(/z$/i.test(text) ? `${text.slice(0, -1)}+00:00` : text)
  return Number.isNaN(parsed.getTime()) ? null : parsed
}

/** `YYYY-MM-DDTHH:MM:SS` in the runtime's local time, the way the labels show a range. */
function localIso(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

function hintLine(message: string): string {
  return tr('memory.query.hint', { message })
}

/** ` score=0.31` when the backend reported a relevance score. */
function scoreSuffix(record: MemoryRecord): string {
  return typeof record.score === 'number' && Number.isFinite(record.score)
    ? ` score=${record.score.toFixed(2)}`
    : ''
}

/** Long lines are cut into fixed-size pieces so `read_file` offset/limit stay useful. */
function boundedSnapshotLines(text: string): string[] {
  const source = text.length === 0 ? [''] : text.replace(/\n$/, '').split(/\r?\n/)
  const lines: string[] = []
  for (const line of source) {
    if (!line) {
      lines.push('')
      continue
    }
    for (let i = 0; i < line.length; i += SNAPSHOT_LINE_CHARS) {
      lines.push(line.slice(i, i + SNAPSHOT_LINE_CHARS))
    }
  }
  return lines
}

/** Writes complete-result snapshots and keeps their number and age bounded. */
class SnapshotWriter {
  constructor(private readonly dir: string) {}

  write(sections: Section[]): { path: string; ranges: SnapshotRange[] } {
    mkdirSync(this.dir, { recursive: true })
    const lines: string[] = []
    const ranges: SnapshotRange[] = []
    for (const [name, content] of sections) {
      const start = lines.length + 1
      lines.push(...boundedSnapshotLines(content))
      ranges.push([name, start, lines.length])
      lines.push('')
    }
    const file = path.join(this.dir, `qmem-${randomBytes(4).toString('hex')}.md`)
    writeFileSync(file, `${lines.join('\n').trimEnd()}\n`, 'utf8')
    this.prune()
    return { path: file, ranges }
  }

  private prune(): void {
    let files: Array<{ file: string; mtime: number }>
    try {
      files = readdirSync(this.dir)
        .filter((name) => name.startsWith('qmem-') && name.endsWith('.md'))
        .map((name) => {
          const file = path.join(this.dir, name)
          return { file, mtime: statSync(file).mtimeMs }
        })
        .sort((a, b) => b.mtime - a.mtime)
    } catch {
      return
    }
    const now = Date.now()
    files.forEach((entry, index) => {
      try {
        if (index >= SNAPSHOT_MAX_FILES || now - entry.mtime > SNAPSHOT_TTL_MS) {
          unlinkSync(entry.file)
        }
      } catch {
        // another writer may have removed it already
      }
    })
  }
}

/** Trims a tool result to the inline limit, pointing at the snapshot when there is one. */
function capInline(text: string, snapshotPath: string | null): string {
  if (text.length <= PAGE_CHAR_LIMIT) return text
  const notice = `\n\n${
    snapshotPath !== null
      ? tr('memory.query.compact_truncated', { path: snapshotPath })
      : tr('memory.query.hard_limit')
  }`
  const keep = Math.max(0, PAGE_CHAR_LIMIT - notice.length)
  return `${text.slice(0, keep).trimEnd()}${notice}`.slice(0, PAGE_CHAR_LIMIT)
}

function snapshotPointer(file: string, ranges: SnapshotRange[]): string {
  const rangeText = ranges
    .map(([name, start, end]) => tr('memory.query.line_range', { name, start, end }))
    .join(tr('memory.query.range_separator'))
  return tr('memory.query.snapshot_pointer', {
    path: file,
    arguments: JSON.stringify(file),
    ranges: rangeText,
  })
}

function parseSummary(raw: string): string {
  try {
    const parsed = JSON.parse(raw) as unknown
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && 'summary' in parsed) {
      const summary = (parsed as { summary: unknown }).summary
      return String(summary)
    }
  } catch {
    // plain text summary
  }
  return raw
}

/**
 * Reports a failed `manage_memory` call together with the action it was
 * running (Python `ManageMemoryTool.execute`). The error still goes on to the
 * registry, which turns it into the error result the model sees.
 */
function reportManageMemoryFailures(tool: Tool): Tool {
  return {
    ...tool,
    async execute(args, ctx) {
      try {
        return await tool.execute(args, ctx)
      } catch (err) {
        const action = String(args['action'] ?? '')
        const memoryId = strArg(args['memory_id'])
        const context = [
          `action='${action}'`,
          ...(memoryId ? [`memory_id='${memoryId}'`] : []),
          ...(action === 'write' ? [`category='${strArg(args['category']) || 'general'}'`] : []),
        ].join(', ')
        log.error(`manage_memory failed (${context}):`, err)
        throw err
      }
    },
  }
}

/**
 * Memory tools (`query_memory`, `manage_memory`) aligned with Python's
 * `tools/memory_tools.py`.
 *
 * `query_memory` searches long-term memory by `query`, recalls a time window by
 * `start`/`end`, or combines both: long-term hits filtered to the window plus an
 * LLM-written summary of that window focused on the query. Results are returned
 * compactly; the complete text is frozen into a snapshot file that `read_file`
 * can page through.
 */
export function createMemoryTools(memory: MemoryAccess, options: MemoryToolsOptions = {}): Tool[] {
  const shortTerm = options.shortTerm ?? null
  const brain = options.brain ?? null
  const snapshots = new SnapshotWriter(
    options.snapshotDir ??
      path.resolve(process.env['COWORKER_DATA_DIR']?.trim() || 'data', 'memory', 'query-memory'),
  )

  const parseTimeBounds = (
    start: string,
    end: string,
  ): { t0: Date; t1: Date } | { error: string } => {
    const candidates: Array<[value: string, parsed: Date | null]> = [
      [start, parseIsoTime(start)],
      [end, parseIsoTime(end)],
    ]
    const invalid = candidates.find(([, parsed]) => parsed === null)
    if (invalid) {
      return {
        error: tr('memory.query.time_parse_failed', {
          error: `Invalid isoformat string: '${invalid[0]}'`,
        }),
      }
    }
    const [t0, t1] = [candidates[0]![1]!, candidates[1]![1]!]
    // A reversed window is used as given, not rejected.
    return t0 <= t1 ? { t0, t1 } : { t0: t1, t1: t0 }
  }

  const rangeLabel = (t0: Date, t1: Date): string =>
    tr('memory.query.range', { start: localIso(t0), end: localIso(t1) })

  const nodeBounds = (node: MemoryTreeNode): [Date, Date] => {
    const a = new Date(node.t_start)
    const b = new Date(node.t_end)
    return a <= b ? [a, b] : [b, a]
  }

  const overlaps = (node: MemoryTreeNode, t0: Date, t1: Date): boolean => {
    const [n0, n1] = nodeBounds(node)
    return n0 <= t1 && t0 <= n1
  }

  /** Memory-tree summaries of the nodes overlapping the window, children indented. */
  const summariesForRange = (t0: Date, t1: Date): string[] => {
    if (!shortTerm) return []
    const out: string[] = []
    const visit = (node: MemoryTreeNode, depth: number): void => {
      if (!overlaps(node, t0, t1)) return
      const [n0, n1] = nodeBounds(node)
      out.push(
        `${'  '.repeat(depth)}- L${node.level} ${localIso(n0)} – ${localIso(n1)} · ${tr('memory.query.summary_line', { count: node.msg_count, summary: node.summary })}`,
      )
      for (const child of node.children) visit(child, depth + 1)
    }
    for (const node of shortTerm.tree.serialize().nodes) visit(node, 0)
    return out
  }

  /** Summarizes the window around the query; falls back to the raw summaries. */
  const timeWindowFocus = async (
    query: string,
    t0: Date,
    t1: Date,
    signal?: AbortSignal,
  ): Promise<string> => {
    if (!shortTerm) return ''
    const sourceText = summariesForRange(t0, t1).join('\n')
    if (!sourceText) return ''
    if (!brain) return paginateText(sourceText, 0, PAGE_CHAR_LIMIT)
    try {
      const raw = await brain.summarize([{ role: 'user', content: sourceText }], {
        contextHint: tr('memory.query.focus_hint', {
          query,
          range: rangeLabel(t0, t1),
        }),
        signal,
      })
      return parseSummary(raw)
    } catch (err) {
      return `${tr('memory.query.focus_failed', { error: errorText(err) })}\n${paginateText(sourceText, 0, PAGE_CHAR_LIMIT)}`
    }
  }

  const writeSnapshot = (sections: Section[]): { path: string | null; pointer: string } => {
    try {
      const { path, ranges } = snapshots.write(sections)
      return { path, pointer: snapshotPointer(path, ranges) }
    } catch (err) {
      return { path: null, pointer: tr('memory.query.snapshot_failed', { error: errorText(err) }) }
    }
  }

  /**
   * How a model reads long-term memory on a backend without a search engine:
   * the Markdown memory directories and Obsidian entity-card directories this
   * scope may read, plus the file layout to expect.
   */
  const fileBackendGuidance = (owner?: string): string => {
    const dirs = memory.readableStorageDirs?.(owner) ?? []
    const entityDirs = memory.readableEntityDirs?.(owner) ?? []
    const listing =
      dirs.length > 0
        ? dirs.map((dir) => `- ${dir}`).join('\n')
        : tr('memory.query.file_backend_no_dirs')
    const entityListing =
      entityDirs.length > 0
        ? entityDirs.map((dir) => `- ${dir}`).join('\n')
        : tr('memory.query.file_backend_no_entity_dirs')
    return tr('memory.query.file_backend_guidance', {
      directories: listing,
      entity_directories: entityListing,
    })
  }

  /** One localized relation line, shared by inline output and the snapshot. */
  const graphEdgeLine = (edge: GraphEdge, index: number): string => {
    const from = edge.valid_from.slice(0, 10)
    const to = edge.valid_to ? edge.valid_to.slice(0, 10) : ''
    const window = to
      ? tr('memory.query.graph_window_historical', { from, to })
      : tr('memory.query.graph_window_active', { from })
    const memory = edge.source_memory_id
      ? tr('memory.query.graph_memory', { id: edge.source_memory_id })
      : ''
    return tr('memory.query.graph_item', {
      index,
      subject: edge.subject_name,
      predicate: edge.predicate,
      object: edge.object_name,
      window,
      memory,
    })
  }

  /** Returns a long result as a snapshot pointer plus a short preview. */
  const foldLargeResult = (content: string): string => {
    if (content.length <= PAGE_CHAR_LIMIT) return content
    const { path, pointer } = writeSnapshot([[tr('memory.query.complete_result'), content]])
    return capInline(`${pointer}\n\n${compactText(content, FOLD_PREVIEW_LIMIT)}`, path)
  }

  const queryCombined = async (
    query: string,
    fields: {
      category?: string
      tags?: string[]
      limit: number
      bounds?: { t0: Date; t1: Date }
      owner?: string
    },
    signal?: AbortSignal,
  ): Promise<string> => {
    const warnings: string[] = []
    const searchable = memory.supportsSearch
    // A backend without search keeps its memories in files the model reads
    // itself; the tool returns the readable directories and the file layout.
    const guidance = searchable ? '' : fileBackendGuidance(fields.owner)
    let longTerm: MemoryRecord[] = []
    if (searchable) {
      try {
        longTerm = await memory.search(
          {
            query,
            top_k: fields.limit,
            ...(fields.category ? { category: fields.category } : {}),
            ...(fields.tags && fields.tags.length > 0 ? { tags: fields.tags } : {}),
            ...(fields.bounds
              ? { start: fields.bounds.t0.toISOString(), end: fields.bounds.t1.toISOString() }
              : {}),
            ...(fields.owner ? { user_id: fields.owner } : {}),
          },
          signal,
        )
      } catch (err) {
        warnings.push(tr('memory.query.query_failed', { source: 'long', error: errorText(err) }))
      }
    }

    let focus = ''
    if (fields.bounds) {
      try {
        focus = await timeWindowFocus(query, fields.bounds.t0, fields.bounds.t1, signal)
      } catch (err) {
        warnings.push(tr('memory.query.query_failed', { source: 'time', error: errorText(err) }))
      }
    }

    // Relations augment the ranked hits; they may also surface on their own
    // when the query names entities but no memory text ranks high enough.
    let graphEdges: GraphEdge[] = []
    let graphMemoryIds: string[] = []
    if (searchable && typeof memory.queryGraph === 'function') {
      try {
        const graph = await memory.queryGraph(
          {
            query,
            seedMemoryIds: longTerm.slice(0, 3).map((record) => record.id),
            ...(fields.bounds
              ? {
                  start: fields.bounds.t0.toISOString(),
                  end: fields.bounds.t1.toISOString(),
                }
              : {}),
            maxHops: 2,
            maxEdges: 10,
            ...(fields.owner ? { owners: [fields.owner] } : {}),
          },
          signal,
        )
        graphEdges = graph.edges
        graphMemoryIds = graph.memoryIds
      } catch (err) {
        warnings.push(tr('memory.query.query_failed', { source: 'graph', error: errorText(err) }))
      }
    }

    // Evidence referenced by the relations that the ranked search did not
    // surface itself, capped so a dense graph cannot flood the result.
    const hydrated: MemoryRecord[] = []
    const seenIds = new Set(longTerm.map((record) => record.id))
    for (const id of graphMemoryIds) {
      if (hydrated.length >= 3) break
      if (seenIds.has(id)) continue
      seenIds.add(id)
      try {
        const record = await memory.get(id)
        if (!record) continue
        const status = record.status ?? 'active'
        if (status === 'archived' || status === 'superseded') continue
        hydrated.push(record)
      } catch (err) {
        warnings.push(
          tr('memory.query.query_failed', { source: `memory ${id}`, error: errorText(err) }),
        )
      }
    }

    if (searchable && longTerm.length === 0 && !focus && graphEdges.length === 0) {
      const content = tr('memory.query.combined_none')
      return warnings.length > 0
        ? capInline(`${content}\n${warnings.map(hintLine).join('\n')}`, null)
        : content
    }

    // On a file backend without a matching window summary, the guidance is the
    // whole answer: the model turns to the files from here.
    if (!searchable && !focus) {
      return warnings.length > 0
        ? capInline(`${guidance}\n${warnings.map(hintLine).join('\n')}`, null)
        : guidance
    }

    longTerm = longTerm.slice(0, fields.limit)
    longTerm.push(...hydrated)
    const compactLines: string[] = []
    const sections: Section[] = []
    const label = fields.bounds ? rangeLabel(fields.bounds.t0, fields.bounds.t1) : ''

    if (focus) {
      compactLines.push(tr('memory.query.focus_title'))
      compactLines.push(`T1. ${label ? `${label}: ` : ''}${compactText(focus)}`)
      sections.push([
        'T1',
        `${tr('memory.query.focus_title')}\n${label ? `${label}: ` : ''}${focus}`,
      ])
    }
    if (longTerm.length > 0) {
      compactLines.push(tr('memory.query.long_title'))
      longTerm.forEach((record, index) => {
        const tagStr = record.tags.length > 0 ? ` #${record.tags.join(' #')}` : ''
        compactLines.push(
          `L${index + 1}. id=${record.id} [${record.category}]${tagStr}${scoreSuffix(record)} ${compactText(record.content)}`,
        )
        sections.push([
          `L${index + 1}`,
          `${tr('memory.query.long_snapshot_title', { id: `L${index + 1}` })}\nid=${record.id} [${record.category}]${tagStr}\n${record.content}`,
        ])
      })
    }
    if (graphEdges.length > 0) {
      const title = tr('memory.query.graph_title')
      const lines = graphEdges.map((edge, index) => graphEdgeLine(edge, index + 1))
      compactLines.push(title, ...lines)
      sections.push(['graph', `${title}\n${lines.join('\n')}`])
    }
    if (guidance) {
      compactLines.push(guidance)
      sections.push(['long-term', guidance])
    }
    if (warnings.length > 0) {
      compactLines.push(...warnings.map(hintLine))
      sections.push(['note', warnings.map(hintLine).join('\n')])
    }

    const { path, pointer } = writeSnapshot(sections)
    return capInline(`${pointer}\n\n${compactLines.join('\n')}`, path)
  }

  /** Recalls a time window from the memory-tree summaries. */
  const recallTimeRange = (t0: Date, t1: Date): ToolExecuteOutput => {
    if (!shortTerm) return failure(tr('memory.query.recall_unconfigured'))
    const label = rangeLabel(t0, t1)
    const summaries = summariesForRange(t0, t1)
    if (summaries.length > 0) {
      return foldLargeResult(
        `${tr('memory.query.summary_header', { range: label })}\n${summaries.join('\n')}`,
      )
    }
    // The TypeScript runtime has no raw-log fallback for windows without a summary.
    return tr('memory.query.summary_missing', { range: label })
  }

  const failure = (content: string): ToolExecuteOutput => ({ content, is_error: true })

  const queryMemoryTool: Tool = {
    concurrencySafe: true,
    definition: {
      name: 'query_memory',
      activityKind: 'explore',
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
          limit: { type: 'integer', default: 5, minimum: 1, maximum: QUERY_MEMORY_MAX_RESULTS },
          start: { type: 'string' },
          end: { type: 'string' },
          owner: { type: 'string' },
          scope: { type: 'string', enum: ['main', 'shared', 'sprite'] },
        },
        required: [],
      },
    },
    async execute(args, ctx): Promise<ToolExecuteOutput> {
      const legacy = LEGACY_QUERY_ARGS.filter(
        (name) => args[name] !== undefined && args[name] !== null,
      ).sort()
      if (legacy.length > 0) {
        return failure(tr('memory.query.legacy_args', { arguments: legacy.join(', ') }))
      }
      const resolvedOwner = resolveMemoryOwner(args)
      if ('error' in resolvedOwner) return failure(resolvedOwner.error)
      const owner = resolvedOwner.owner
      const query = strArg(args['query'])
      const hasQuery = query.length > 0
      const start = strArg(args['start'])
      const end = strArg(args['end'])
      // `top_k` is accepted as an alias of `limit`.
      const limit = Math.max(
        1,
        Math.min(QUERY_MEMORY_MAX_RESULTS, intArg(args['limit'] ?? args['top_k'], 5)),
      )
      const category = strArg(args['category']) || undefined
      const tags = Array.isArray(args['tags'])
        ? args['tags'].map((tag) => String(tag).trim()).filter(Boolean)
        : undefined

      if (start || end) {
        if (!(start && end)) return failure(tr('memory.query.needs_range'))
        const bounds = parseTimeBounds(start, end)
        if ('error' in bounds) return failure(bounds.error)
        if (hasQuery) {
          return queryCombined(
            query,
            { category, tags, limit, bounds, ...(owner ? { owner } : {}) },
            ctx.signal,
          )
        }
        if (owner) return failure(tr('memory.owner.needs_query'))
        return recallTimeRange(bounds.t0, bounds.t1)
      }
      if (hasQuery) {
        return queryCombined(
          query,
          { category, tags, limit, ...(owner ? { owner } : {}) },
          ctx.signal,
        )
      }
      if (category || (tags && tags.length > 0)) {
        return failure(tr('memory.query.filter_needs_query'))
      }
      return failure(tr('memory.query.needs_input'))
    },
  }

  const manageMemoryTool: Tool = {
    definition: {
      name: 'manage_memory',
      description:
        'Manage long-term memory: write new memory, update existing content, associate tags, soft-archive (delete), or manage entity relations.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['write', 'update', 'associate', 'delete', 'relate'] },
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
          /** Older memories this write replaces; they become `superseded`. */
          supersedes: {
            type: 'array',
            items: { type: 'string' },
          },
          /** Temporal entity relations between two entities. */
          relations: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                subject: { type: 'string' },
                predicate: { type: 'string' },
                object: { type: 'string' },
                op: { type: 'string', enum: ['add', 'invalidate'] },
              },
              required: ['subject', 'predicate', 'object'],
            },
          },
          infer: { type: 'boolean' },
          owner: { type: 'string' },
          scope: { type: 'string', enum: ['main', 'shared', 'sprite'] },
        },
        required: ['action'],
      },
    },
    async execute(args, ctx): Promise<ToolExecuteOutput> {
      const action = String(args['action'] ?? '')
      const resolvedOwner = resolveMemoryOwner(args)
      if ('error' in resolvedOwner) return failure(resolvedOwner.error)
      const owner = resolvedOwner.owner
      const tags = Array.isArray(args['tags'])
        ? args['tags'].map((tag) => String(tag).trim()).filter(Boolean)
        : []
      // Standard `{ subject, predicate, object, op }` objects; legacy
      // `"Subject | Predicate | Object"` strings still parse for callers that
      // pass them programmatically.
      const relations: ResolvedMemoryRelation[] = normalizeRelations(args['relations'])
      const memoryId = strArg(args['memory_id'])

      /** An explicit owner only reaches records that belong to that namespace. */
      const ownedByRequestedOwner = async (targetId = memoryId): Promise<boolean> => {
        if (!owner) return true
        const record = await memory.get(targetId)
        return Boolean(record && isSameMemoryUser(record.user_id, owner))
      }

      if (action === 'write') {
        const content = typeof args['content'] === 'string' ? args['content'] : ''
        if (!content.trim()) {
          return failure(tr('memory.query.write_needs_content'))
        }
        const supersedes = Array.isArray(args['supersedes'])
          ? [...new Set(args['supersedes'].map((id) => String(id).trim()).filter(Boolean))]
          : []
        // Check the replacement targets before writing, so an explicit owner
        // can never archive a memory outside its namespace.
        for (const id of supersedes) {
          if (!(await ownedByRequestedOwner(id))) {
            return failure(tr('memory.manage.missing', { id }))
          }
        }
        const res = await memory.write(content, {
          category: strArg(args['category']) || 'general',
          ...(tags.length > 0 ? { tags } : {}),
          ...(relations.length > 0 ? { relations } : {}),
          ...(supersedes.length > 0 ? { supersedes } : {}),
          ...(typeof args['infer'] === 'boolean' ? { infer: args['infer'] } : {}),
          ...(owner ? { userId: owner } : {}),
          ...(owner === SHARED_MEMORY_OWNER ? { shared: true } : {}),
          signal: ctx.signal,
        })
        if (res.status === 'empty') {
          return tr('memory.manage.not_stored')
        }
        // Report every memory the write touched so auto-recall does not repeat it.
        const touched = [...new Set([...res.ids, ...(res.updatedIds ?? [])])]
        if (touched.length === 0) return tr('memory.manage.not_stored')
        const lines = touched.map((id) => tr('memory.query.remembered', { id }))
        if (res.supersededIds && res.supersededIds.length > 0) {
          lines.push(tr('memory.query.superseded', { ids: res.supersededIds.join(', ') }))
        }
        return {
          content: lines.join('\n'),
          recalled_memory_ids: touched,
        }
      }
      if (action === 'update') {
        if (!memoryId) return failure(tr('memory.query.update_needs_id'))
        const content = strArg(args['content'])
        if (!content) return failure(tr('memory.query.update_needs_content'))
        if (!(await ownedByRequestedOwner())) {
          return failure(tr('memory.manage.missing', { id: memoryId }))
        }
        const updated = await memory.update(memoryId, content, {
          ...(tags.length > 0 ? { tags } : {}),
          ...(strArg(args['category']) ? { category: strArg(args['category']) } : {}),
          ...(relations.length > 0 ? { relations } : {}),
          signal: ctx.signal,
        })
        if (!updated) return failure(tr('memory.manage.missing', { id: memoryId }))
        return tr('memory.query.updated', { id: memoryId })
      }
      if (action === 'associate') {
        if (!memoryId) return failure(tr('memory.query.associate_needs_id'))
        if (tags.length === 0) return failure(tr('memory.query.associate_needs_tags'))
        if (!(await ownedByRequestedOwner())) {
          return failure(tr('memory.manage.missing', { id: memoryId }))
        }
        const merged = await memory.associateTags(memoryId, tags, ctx.signal)
        if (!merged) return failure(tr('memory.manage.missing', { id: memoryId }))
        return tr('memory.query.associated', { tags: merged.join(', '), id: memoryId })
      }
      if (action === 'relate') {
        if (relations.length === 0) {
          return failure(tr('memory.query.relate_needs_relations'))
        }
        if (memoryId) {
          // A relation recorded from a memory must point at a memory this
          // caller can write against; otherwise the explicit owner could be
          // used to annotate another namespace's record.
          const source = await memory.get(memoryId)
          if (!source || !(await ownedByRequestedOwner())) {
            return failure(tr('memory.manage.missing', { id: memoryId }))
          }
        }
        const applied = await memory.applyRelations(relations, {
          ...(owner ? { userId: owner } : {}),
          ...(owner === SHARED_MEMORY_OWNER ? { shared: true } : {}),
          ...(memoryId ? { sourceMemoryId: memoryId } : {}),
          ...(ctx.signal ? { signal: ctx.signal } : {}),
        })
        return tr('memory.query.related', {
          added: applied.added,
          invalidated: applied.invalidated,
        })
      }
      if (action === 'delete') {
        if (!memoryId) return failure(tr('memory.query.delete_needs_id'))
        if (!(await ownedByRequestedOwner())) {
          return failure(tr('memory.manage.missing', { id: memoryId }))
        }
        // Delete is a soft archive: the record can still be restored, and
        // writing the same fact again is no longer treated as a duplicate.
        const ok = await memory.delete(memoryId)
        return ok
          ? tr('memory.query.archived', { id: memoryId })
          : failure(tr('memory.manage.missing', { id: memoryId }))
      }
      return failure(tr('tool_result.common.unknown_action', { action }))
    },
  }

  return [queryMemoryTool, reportManageMemoryFailures(manageMemoryTool)]
}
