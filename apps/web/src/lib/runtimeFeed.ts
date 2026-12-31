import type { RuntimeLogEvent } from '../api/types'
import type { TranslateFn } from '../i18n/admin'
import { terminalText } from '../lib/terminalText'

const EXPLORE_TOOLS = new Set([
  'search_web',
  'fetch_url',
  'browser_open',
  'browser_screenshot',
  'browser_action',
  'browser_get_content',
  'browser_close',
  'browser_view',
  'browser_list_sessions',
  'read_file',
  'write_file',
  'list_directory',
  'find_files',
  'grep_files',
  'query_memory',
  'get_context',
  'execute_code',
  'get_code_result',
  'view_image',
  'visual_analyze',
])

export type ActivityState = 'thinking' | 'sleeping' | 'communicating' | 'exploring' | 'idle'

/** 从日志流事件推断 agent 当前活动状态。 */
export function activityStateFromEvents(events: RuntimeLogEvent[]): { state: ActivityState } {
  if (events.length === 0) return { state: 'idle' }

  const resolved = new Set<string>()
  for (const e of events) {
    if (e.type === 'tool_result' && e.id) resolved.add(e.id)
  }

  // 找最新的 thinking_start 和 llm_response 位置
  let lastThinkIdx = -1
  let lastLlmIdx = -1
  for (let i = events.length - 1; i >= 0; i--) {
    if (lastThinkIdx === -1 && events[i].type === 'thinking_start') lastThinkIdx = i
    if (lastLlmIdx === -1 && events[i].type === 'llm_response') lastLlmIdx = i
    if (lastThinkIdx !== -1 && lastLlmIdx !== -1) break
  }
  // 有 thinking_start 且之后没有 llm_response → 仍在思考
  if (lastThinkIdx !== -1 && (lastLlmIdx === -1 || lastLlmIdx < lastThinkIdx)) {
    return { state: 'thinking' }
  }

  // 从最新往前找未结算的 tool_call
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]
    if (e.type !== 'tool_call') continue
    if (e.id && resolved.has(e.id)) continue
    const name = e.name || ''
    if (name === 'sleep') return { state: 'sleeping' }
    if (name === 'communicate') return { state: 'communicating' }
    if (EXPLORE_TOOLS.has(name)) return { state: 'exploring' }
    return { state: 'thinking' }
  }

  return { state: 'idle' }
}

// 运行日志的「展示行」模型 —— 把 append-only 的后端日志事件（interactions.jsonl，经
// RuntimeEventCollector 初级处理）归并成可变的行：thinking 是长态（thinking_start →
// llm_response 结束的生命周期），tool_call 与 tool_result 按 tool-call id 配对、在同一行
// 原地结算（调用中 → 成功/失败）。communicate / get_skill 从 tool_call 派生专属行。
export type FeedKind = 'msg_in' | 'msg_out' | 'thinking' | 'sleep' | 'tool' | 'skill_load' | 'raw'

export type FeedStatus = 'active' | 'done' | 'pending' | 'ok' | 'err'

export interface FeedRow {
  /** 跨多次派生保持稳定，避免重放入场动画；工具行取 tool-call id，其余取 seq */
  key: string
  kind: FeedKind
  status?: FeedStatus
  ts?: string
  tag: string
  text: string
  /** 已结算阶段的耗时（由起止日志时间戳计算，单位：毫秒）。 */
  durationMs?: number
  /** 是否在文末挂呼吸省略号（thinking 进行时） */
  dots?: boolean
  /** Whether this row falls back to the generic tool-call wording. */
  genericTool?: boolean
}

/** A field as plain text: escape sequences in tool output are not shown. */
function clean(s?: unknown): string {
  const text = typeof s === 'string' ? s : s == null ? '' : String(s)
  return terminalText(text).trim()
}

// 前端合成文案（多字段拼接 / JSON 兜底）可能很长，单靠 CSS text-overflow 在 preserve-3d 翻转卡里
// 不一定可靠 —— 故在数据侧也兜底截断并缀省略号。已以 … 结尾（后端截断过的字段）不重复叠加。
const MAX_TEXT = 100
// 引号内的自由文本（消息/查询）单独的截断预算：比整行预算小，确保 frontend 自身就能截断并缀省略号，
// 不依赖后端是否已截断（否则像 message_in 这种合成短于整行预算的行，整行 cut 永不触发，… 全靠后端）。
const PREVIEW_MAX = 80
function cut(s: string, n: number = MAX_TEXT): string {
  return s.length <= n ? s : s.slice(0, n).replace(/…$/, '') + '…'
}

/**
 * 后端日志使用 ISO 时间戳；仅在完整的起止配对且时间顺序正确时展示耗时。
 * 这样历史回放窗口刚好截断起点的孤立 result 不会被误标为 0 秒。
 */
function durationBetween(start?: string, end?: string): number | undefined {
  const startedAt = start ? Date.parse(start) : NaN
  const endedAt = end ? Date.parse(end) : NaN
  if (!Number.isFinite(startedAt) || !Number.isFinite(endedAt) || endedAt < startedAt)
    return undefined
  return endedAt - startedAt
}

function recordDuration(row: FeedRow, completedAt?: string): void {
  const durationMs = durationBetween(row.ts, completedAt)
  if (durationMs !== undefined) row.durationMs = durationMs
}

/** 非工具行的稳定 key：用单调 seq；缺失时退回 ts。 */
function seqKey(e: RuntimeLogEvent): string {
  return e.seq != null ? `s${e.seq}` : `t${e.ts || ''}`
}
/** 工具行的稳定 key：用 tool-call id（保证 call↔result 同 key 原地结算 + 去重）。 */
function toolKey(e: RuntimeLogEvent): string {
  return e.id || seqKey(e)
}

function msgInMeta(e: RuntimeLogEvent, t: TranslateFn): Pick<FeedRow, 'tag'> {
  const participant = clean(e.participant_id).toLowerCase()
  const source = clean(e.source).toLowerCase()
  if (participant === 'system') return { tag: t('status.system_message') }
  if (source === 'bubble') return { tag: t('status.bubble_message') }
  if (source === 'ws') return { tag: t('status.connection_message') }
  return { tag: t('common.message_received') }
}

function msgInRow(e: RuntimeLogEvent, t: TranslateFn): FeedRow {
  const who = clean(e.participant_id) || t('common.unknown')
  const preview = cut(clean(e.content), PREVIEW_MAX)
  const meta = msgInMeta(e, t)
  return { key: seqKey(e), kind: 'msg_in', ts: e.ts, ...meta, text: cut(`${who} · "${preview}"`) }
}

// communicate 工具调用 → 发送回复行（收件人/消息从 tool_call 的脱敏参数派生）
function commRow(e: RuntimeLogEvent, t: TranslateFn): FeedRow {
  const args = e.arguments || {}
  const who = clean(args.participant_id) || t('common.unknown')
  const preview = cut(clean(args.message), PREVIEW_MAX)
  return {
    key: toolKey(e),
    kind: 'msg_out',
    ts: e.ts,
    tag: t('status.reply_sent'),
    text: cut(`→ ${who} · "${preview}"`),
  }
}

// get_skill 工具调用 → 加载技能行（技能名从 tool_call 的参数派生）
function skillCallRow(e: RuntimeLogEvent, t: TranslateFn): FeedRow {
  const args = e.arguments || {}
  const name = clean(args.skill_name) || 'skill'
  return {
    key: toolKey(e),
    kind: 'skill_load',
    ts: e.ts,
    tag: t('status.load_skill'),
    text: t('status.name_loaded', { name }),
  }
}

// 从后端透传的脱敏摘要参数取一个字段（已截断），缺失时空串。
function arg(e: RuntimeLogEvent, k: string): string {
  return clean((e.arguments || {})[k])
}

// 工具 → 按种别生成可读摘要 { tag（动词标签）, text（内容）}。用后端透传的摘要参数把
// 「toolname() 调用中」升级成一句话。表外工具回退到通用「工具调用 / name()」（见 toolPendingRow）。
// communicate / get_skill 已有专属行（commRow/skillCallRow），不在此表。
const TOOL_SUMMARY: Record<
  string,
  (e: RuntimeLogEvent, t: TranslateFn) => { tag: string; text: string }
> = {
  read_file: (e, t) => ({
    tag: t('status.read_file'),
    text: arg(e, 'path') || t('status.read_file'),
  }),
  write_file: (e, t) => ({
    tag: t('status.write_file'),
    text: arg(e, 'path') || t('status.write_file'),
  }),
  list_directory: (e, t) => ({
    tag: t('status.browse_directory'),
    text: arg(e, 'path') || t('status.current_directory'),
  }),
  find_files: (e, t) => ({
    tag: t('status.find_files'),
    text: arg(e, 'pattern') || t('status.find_files'),
  }),
  grep_files: (e, t) => ({
    tag: t('status.search_content'),
    text:
      [arg(e, 'pattern'), arg(e, 'path')].filter(Boolean).join(' · ') || t('status.search_content'),
  }),
  search_web: (e, t) => ({
    tag: t('status.search_the_web'),
    text: arg(e, 'query') ? `"${cut(arg(e, 'query'), PREVIEW_MAX)}"` : t('status.search_the_web'),
  }),
  fetch_url: (e, t) => ({
    tag: t('status.fetch_webpage'),
    text: arg(e, 'url') || t('status.fetch_webpage'),
  }),
  query_memory: (e, t) => {
    if (arg(e, 'start') || arg(e, 'end')) {
      return {
        tag: t('status.recall_time_range'),
        text:
          [arg(e, 'start'), arg(e, 'end')].filter(Boolean).join(' → ') ||
          t('status.recall_time_range'),
      }
    }
    return {
      tag: t('status.search_memory'),
      text: arg(e, 'query')
        ? `"${cut(arg(e, 'query'), PREVIEW_MAX)}"`
        : t('status.view_memory_time_range'),
    }
  },
  manage_memory: (e, t) => {
    const act =
      (
        {
          write: 'status.write',
          update: 'status.update',
          associate: 'status.tag',
          delete: 'common.delete',
        } as Record<string, string>
      )[arg(e, 'action')] || 'status.organize'
    const memoryAction = t('status.action_memory', { action: t(act) })
    return { tag: memoryAction, text: arg(e, 'content') || memoryAction }
  },
  execute_code: (e, t) => ({
    tag: t('status.run_code'),
    text: arg(e, 'code') || t('status.run_code'),
  }),
  task_create: (e, t) => ({
    tag: t('status.create_task'),
    text: arg(e, 'description') || t('status.create_task'),
  }),
  task_update: (e, t) => ({
    tag: t('status.update_task'),
    text:
      [arg(e, 'task_id'), arg(e, 'status')].filter(Boolean).join(' → ') || t('status.update_task'),
  }),
  set_alarm: (e, t) => ({
    tag: t('status.set_reminder'),
    text:
      [arg(e, 'trigger_at'), arg(e, 'message')].filter(Boolean).join(' · ') ||
      t('status.set_reminder'),
  }),
  bubble_spawn: (e, t) => ({
    tag: t('status.spawn_bubble'),
    text: arg(e, 'goal') || t('status.spawn_bubble'),
  }),
  switch_model: (e, t) => ({
    tag: t('common.switch_model'),
    text: arg(e, 'model_id') || t('common.switch_model'),
  }),
}

function toolPendingRow(e: RuntimeLogEvent, t: TranslateFn): FeedRow {
  const tool = clean(e.name) || 'tool'
  const sum = TOOL_SUMMARY[tool]?.(e, t)
  return {
    key: toolKey(e),
    kind: 'tool',
    status: 'pending',
    ts: e.ts,
    tag: sum?.tag || t('common.tool_calls'),
    text: cut(sum?.text || t('status.tool_in_progress', { tool })),
    genericTool: !sum,
  }
}

// sleep 工具调用 → 休息长态行（与 thinking 相反的缓慢蓝色呼吸 + z·z·z），由其 tool_result 结束为「已唤醒」
function sleepRow(e: RuntimeLogEvent, t: TranslateFn): FeedRow {
  const secs = clean((e.arguments || {}).seconds)
  const waitsForEvent = secs === '0'
  return {
    key: toolKey(e),
    kind: 'sleep',
    status: 'active',
    ts: e.ts,
    tag: t(waitsForEvent ? 'status.waiting_for_events' : 'status.resting'),
    text: waitsForEvent
      ? t('status.waiting_for_an_external_message_alarm_or_task')
      : secs
        ? t('status.sleeping_for_seconds_sec_keeping_only_heartbeat', { seconds: secs })
        : t('status.entering_low_frequency_standby_keeping_only'),
  }
}

// 结束休息行（sleep 的 tool_result 抵达＝醒来；提前唤醒也走此路）
function concludeSleep(row: FeedRow, t: TranslateFn, wakeContent?: string): void {
  row.status = 'done'
  row.tag = t('status.awake')
  row.text = wakeContent ? cut(wakeContent) : t('status.resumed_from_sleep')
}

function thinkingActiveRow(e: RuntimeLogEvent, t: TranslateFn): FeedRow {
  const cycle = e.cycle != null ? t('status.cycle_cycle', { cycle: e.cycle }) : ''
  const effort = e.thinking_effort ? ` · ${e.thinking_effort}` : ''
  return {
    key: seqKey(e),
    kind: 'thinking',
    status: 'active',
    ts: e.ts,
    tag: `${t('common.thinking')}${effort}`,
    text: `${cycle}${t('status.weaving_clues_and_weighing_the_next_step')}`,
    dots: true,
  }
}

function rawRow(e: RuntimeLogEvent, t: TranslateFn): FeedRow {
  const text = clean(e.content) || clean(e.name) || JSON.stringify(e)
  return { key: seqKey(e), kind: 'raw', ts: e.ts, tag: t('status.raw_event'), text: cut(text) }
}

/** 结束思考行：可选地用模型这一轮的输出（llm_response.content）作为「思考完成」文案。 */
function concludeThinking(
  row: FeedRow,
  t: TranslateFn,
  conclusion?: string,
  completedAt?: string,
  effort?: string,
): void {
  row.status = 'done'
  row.tag = `${t('status.thinking_complete')}${effort ? ` · ${effort}` : ''}`
  row.text = cut(clean(conclusion) || t('status.a_conclusion_was_reached'))
  row.dots = false
  recordDuration(row, completedAt)
}

/** 结束仍处于 active 的思考行（除非本次事件本身就是 thinking_start）。 */
function settleThinking(
  rows: FeedRow[],
  keepActive: boolean,
  t: TranslateFn,
  completedAt?: string,
): void {
  if (keepActive) return
  for (let i = rows.length - 1; i >= 0; i--) {
    const r = rows[i]
    if (r.kind === 'thinking' && r.status === 'active')
      concludeThinking(r, t, undefined, completedAt)
  }
}

function lastActiveThinking(rows: FeedRow[]): FeedRow | undefined {
  for (let i = rows.length - 1; i >= 0; i--) {
    if (rows[i].kind === 'thinking' && rows[i].status === 'active') return rows[i]
  }
  return undefined
}

function resolveTool(row: FeedRow, e: RuntimeLogEvent, t: TranslateFn): void {
  const ok = !e.is_error
  const preview = clean(e.content)
  row.status = ok ? 'ok' : 'err'
  // 保留工具专属图标 + 调用时的种别文案（读取了哪个文件、搜了什么…），靠配色/动效区分成败。
  // 通用行（无专属 tag）才回落到「工具完成/工具失败」。
  if (row.genericTool) row.tag = ok ? t('status.tool_completed') : t('status.tool_failed')
  if (preview) row.text = cut(`${row.text} · ${preview}`)
  else if (!ok) row.text = `${row.text} · ${t('common.failed')}`
}

/**
 * 把后端日志事件流派生成展示行。纯函数、可记忆化（事件流上限 80，整表重算开销可忽略）。
 */
export function deriveFeedRows(events: RuntimeLogEvent[], t: TranslateFn): FeedRow[] {
  const rows: FeedRow[] = []

  for (const e of events) {
    const type = e.type || 'raw'

    // —— tool 结果：按 tool-call id 命中对应调用行，原地结算 ——
    if (type === 'tool_result') {
      const ok = !e.is_error
      const target =
        rows.find((r) => r.key === e.id) ||
        [...rows].reverse().find((r) => r.kind === 'tool' && r.status === 'pending')
      if (target) {
        if (target.kind === 'msg_out') {
          if (!ok) target.tag = t('status.send_failed')
        } else if (target.kind === 'skill_load') {
          if (!ok) {
            target.tag = t('status.skill_load_failed')
            target.text = target.text.replace(t('status.loaded'), t('status.failed_to_load'))
          }
        } else if (target.kind === 'sleep') concludeSleep(target, t, clean(e.content))
        else resolveTool(target, e, t)
        recordDuration(target, e.ts)
        continue
      }
      // 没有对应调用（如历史回放窗口起点在调用之后）→ 单独成行兜底
      if (clean(e.name) === 'sleep') {
        const slept = sleepRow(e, t)
        concludeSleep(slept, t, clean(e.content))
        rows.push(slept)
        continue
      }
      const standalone = toolPendingRow(e, t)
      resolveTool(standalone, e, t)
      rows.push(standalone)
      continue
    }

    // —— 长态起点：thinking_start ——
    if (type === 'thinking_start') {
      settleThinking(rows, true, t)
      if (!lastActiveThinking(rows)) rows.push(thinkingActiveRow(e, t))
      continue
    }

    // —— 长态终点：llm_response 结束当前思考行（以其内容为完成文案）——
    if (type === 'llm_response') {
      const active = lastActiveThinking(rows)
      if (active) concludeThinking(active, t, e.content, e.ts, e.thinking_effort)
      else
        rows.push({
          ...thinkingActiveRow(e, t),
          status: 'done',
          tag: t('status.thinking_complete'),
          text: cut(clean(e.content) || t('status.a_conclusion_was_reached')),
          dots: false,
        })
      continue
    }

    // —— 其余事件：先结束任何悬挂的思考行，再成行 ——
    settleThinking(rows, false, t, e.ts)

    switch (type) {
      case 'message_in':
        rows.push(msgInRow(e, t))
        break
      case 'tool_call': {
        // 按工具名派生专属行：communicate→发送回复、get_skill→加载技能，其余→通用工具行
        const toolName = clean(e.name)
        if (toolName === 'communicate') rows.push(commRow(e, t))
        else if (toolName === 'get_skill') rows.push(skillCallRow(e, t))
        else if (toolName === 'sleep') rows.push(sleepRow(e, t))
        else rows.push(toolPendingRow(e, t))
        break
      }
      default:
        rows.push(rawRow(e, t))
    }
  }

  return rows
}
