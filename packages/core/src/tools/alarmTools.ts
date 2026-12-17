import type {
  TriggerKind,
  TriggerPolicy,
  TriggerRecord,
  TriggerSpec,
  TriggerSpecInput,
} from '@coworker/contracts'
import {
  TriggerKindSchema,
  TriggerPolicyInputSchema,
  TriggerSpecInputSchema,
} from '@coworker/contracts'
import { tr } from '@coworker/i18n'
import type { TriggerEngine } from '../triggers/engine.js'
import { redactTriggerRecordForRead } from '../triggers/httpHeaders.js'
import { describeTriggerSpec } from '../triggers/policy.js'
import { TriggerLimitError } from '../triggers/store.js'
import type { TriggerStore } from '../triggers/store.js'
import { loadTriggerRuntimeConfig } from '../triggers/types.js'
import {
  assertTriggerKindEnabled,
  validateRawTriggerEnums,
  validateTriggerSpecForCreate,
} from '../triggers/validation.js'
import { generateWebhookToken, webhookTriggerUrl } from '../triggers/webhookSource.js'
import type { Tool } from './registry.js'

export { TriggerStore as AlarmStore } from '../triggers/store.js'
export type { AlarmRecord } from '../triggers/types.js'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function issueSummary(error: { issues: Array<{ path: PropertyKey[]; message: string }> }): string {
  return error.issues
    .map((issue) => {
      const path = issue.path.length > 0 ? `${issue.path.map(String).join('.')}: ` : ''
      return `${path}${issue.message}`
    })
    .join('; ')
}

/** `YYYY-MM-DD HH:MM:SS` in the runtime's local time, the format set_alarm takes. */
function formatAlarmTime(iso: string): string {
  const parsed = new Date(iso)
  if (Number.isNaN(parsed.getTime())) return iso
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${parsed.getFullYear()}-${pad(parsed.getMonth() + 1)}-${pad(parsed.getDate())} ${pad(parsed.getHours())}:${pad(parsed.getMinutes())}:${pad(parsed.getSeconds())}`
}

function parseAlarmTime(raw: string): Date | null {
  const text = raw.trim()
  if (!text) return null
  // Accepts "YYYY-MM-DD HH:MM:SS" and ISO forms, including a trailing Z.
  const normalized = /z$/i.test(text) ? `${text.slice(0, -1)}+00:00` : text
  const parsed = new Date(normalized)
  return Number.isNaN(parsed.getTime()) ? null : parsed
}

function normalizeRepeat(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.trunc(value) : null
}

function resolveSupportedKinds(options?: {
  engine?: TriggerEngine
  supportedKinds?: readonly TriggerKind[]
}): TriggerKind[] {
  if (options?.supportedKinds) return [...options.supportedKinds]
  const fromEngine = options?.engine?.supportedKinds() ?? []
  return fromEngine.length > 0 ? fromEngine : ['time']
}

/** Validates a caller-supplied partial policy and its expiry timestamp. */
function parsePolicy(raw: unknown): Partial<TriggerPolicy> | undefined {
  if (raw === undefined || raw === null) return undefined
  if (!isRecord(raw)) {
    throw new Error(tr('tool_result.alarm.invalid_policy', { error: 'Expected an object' }))
  }
  const parsed = TriggerPolicyInputSchema.safeParse(raw)
  if (!parsed.success) {
    throw new Error(tr('tool_result.alarm.invalid_policy', { error: issueSummary(parsed.error) }))
  }
  const expiresAt = parsed.data.expires_at
  if (typeof expiresAt === 'string' && expiresAt.trim() !== '') {
    const expiresMs = Date.parse(expiresAt)
    if (!Number.isFinite(expiresMs)) {
      throw new Error(
        tr('tool_result.alarm.invalid_policy', { error: 'expires_at must be an ISO timestamp' }),
      )
    }
    if (expiresMs <= Date.now()) {
      throw new Error(tr('tool_result.alarm.expires_in_past', { time: expiresAt }))
    }
  }
  return parsed.data
}

function isLive(record: TriggerRecord): boolean {
  return (
    record.state.status === 'active' ||
    record.state.status === 'paused' ||
    record.state.status === 'error'
  )
}

/**
 * Turns a creation-time trigger into the persisted form, generating a webhook
 * token when the caller did not supply one. The plaintext token is returned
 * separately so it can be shown exactly once; only its digest is persisted.
 */
export function prepareTriggerForCreate(spec: TriggerSpecInput): {
  trigger: TriggerSpec
  webhookToken?: string
} {
  if (spec.kind !== 'webhook') return { trigger: spec }
  // Either both identity fields came from the caller or the runtime generates
  // a fresh pair. Mixing a caller hash with a generated preview would produce
  // a token that can never authenticate.
  if (spec.token_hash && spec.token_preview) {
    return {
      trigger: {
        kind: 'webhook',
        token_hash: spec.token_hash,
        token_preview: spec.token_preview,
        ...(spec.label !== undefined ? { label: spec.label } : {}),
        ...(spec.payload_pattern !== undefined ? { payload_pattern: spec.payload_pattern } : {}),
      },
    }
  }
  const material = generateWebhookToken()
  return {
    trigger: {
      kind: 'webhook',
      token_hash: material.tokenHash,
      token_preview: material.tokenPreview,
      ...(spec.label !== undefined ? { label: spec.label } : {}),
      ...(spec.payload_pattern !== undefined ? { payload_pattern: spec.payload_pattern } : {}),
    },
    webhookToken: material.token,
  }
}

/**
 * Alarm/trigger tools aligned with Python's `tools/alarm_tools.py`. The three
 * historical names stay unchanged: `set_alarm`, `list_alarms`, `cancel_alarm`.
 * Legacy `trigger_at`/`fire_at`/`delay_seconds`/`repeat_seconds` callers keep
 * their exact validation and confirmation text; `trigger`/`policy`/`tags`
 * activate the unified trigger model.
 */
export function createAlarmTools(
  store: TriggerStore,
  options?: {
    engine?: TriggerEngine
    supportedKinds?: readonly TriggerKind[]
    /** Workspace root for `file` triggers created through this tool. */
    workspaceRoot?: string
    /** Treat that workspace as an advisory base rather than a watch boundary. */
    allowOutsideWorkspace?: boolean
    /** Additional paths this runtime must not watch. */
    blockedPaths?: readonly string[]
  },
): Tool[] {
  const supportedKinds = resolveSupportedKinds(options)

  const setAlarm: Tool = {
    definition: {
      name: 'set_alarm',
      description:
        'Schedule a future reminder alarm by ISO timestamp (trigger_at), optionally repeating, or create a unified trigger with a `trigger` condition (time, cron, message, no_reply, idle, lifecycle, file, webhook, http_poll, command_probe).',
      parameters: {
        type: 'object',
        properties: {
          trigger_at: { type: 'string' },
          message: { type: 'string' },
          alarm_id: { type: 'string' },
          repeat_seconds: { type: 'integer', minimum: 1 },
          trigger: {
            type: 'object',
            properties: {
              kind: { type: 'string', enum: TriggerKindSchema.options },
            },
            required: ['kind'],
            additionalProperties: true,
          },
          policy: { type: 'object', additionalProperties: true },
          tags: { type: 'array', items: { type: 'string' } },
        },
        required: ['message'],
      },
    },
    async execute(args) {
      const message = String(args['message'] ?? '').trim()
      const requestedId = typeof args['alarm_id'] === 'string' ? args['alarm_id'].trim() : ''
      const tags = Array.isArray(args['tags'])
        ? args['tags']
            .filter((tag): tag is string => typeof tag === 'string')
            .map((tag) => tag.trim())
            .filter(Boolean)
        : undefined

      if (args['trigger'] !== undefined && args['trigger'] !== null) {
        validateRawTriggerEnums(args['trigger'])
        const parsedTrigger = TriggerSpecInputSchema.safeParse(args['trigger'])
        if (!parsedTrigger.success) {
          throw new Error(
            tr('tool_result.alarm.invalid_trigger', {
              error: issueSummary(parsedTrigger.error),
            }),
          )
        }
        const { trigger, webhookToken } = prepareTriggerForCreate(parsedTrigger.data)
        const triggerConfig = options?.engine?.config ?? loadTriggerRuntimeConfig()
        assertTriggerKindEnabled(trigger.kind, triggerConfig)
        if (!supportedKinds.includes(trigger.kind)) {
          throw new Error(
            tr('tool_result.alarm.unsupported_kind', {
              kind: trigger.kind,
              supported: supportedKinds.join(', '),
            }),
          )
        }
        const policy = parsePolicy(args['policy'])
        validateTriggerSpecForCreate(trigger, new Date(), {
          workspaceRoot: options?.workspaceRoot,
          allowOutsideWorkspace: options?.allowOutsideWorkspace,
          blockedPaths: options?.blockedPaths,
          triggerConfig,
        })
        try {
          const record = store.upsert({
            id: requestedId || null,
            message,
            trigger,
            policy,
            tags,
            maxActive: options?.engine?.config.maxActivePerRuntime,
            workspaceRoot: options?.workspaceRoot,
            allowOutsideWorkspace: options?.allowOutsideWorkspace,
            blockedPaths: options?.blockedPaths,
          })
          if (webhookToken) {
            return tr('tool_result.alarm.webhook_created', {
              id: record.id,
              url: webhookTriggerUrl(webhookToken),
              token: webhookToken,
            })
          }
          return tr('tool_result.alarm.set_trigger', {
            id: record.id,
            kind: record.trigger.kind,
            condition: describeTriggerSpec(record.trigger),
          })
        } catch (err) {
          if (err instanceof TriggerLimitError) {
            throw new Error(tr('tool_result.alarm.limit', { max: err.max }), { cause: err })
          }
          throw err
        }
      }

      const rawTime =
        typeof args['trigger_at'] === 'string'
          ? args['trigger_at']
          : typeof args['fire_at'] === 'string'
            ? args['fire_at']
            : ''
      let fireAt = parseAlarmTime(rawTime)
      let shownTime = rawTime.trim()
      // `fire_at` and `delay_seconds` stay accepted for callers that used them before.
      if (!fireAt && typeof args['delay_seconds'] === 'number' && args['delay_seconds'] > 0) {
        fireAt = new Date(Date.now() + args['delay_seconds'] * 1000)
        shownTime = formatAlarmTime(fireAt.toISOString())
      }
      if (!fireAt) throw new Error(tr('tool_result.alarm.invalid_time'))
      const delaySeconds = (fireAt.getTime() - Date.now()) / 1000
      if (delaySeconds < 0) {
        throw new Error(tr('tool_result.alarm.past_time', { time: shownTime }))
      }
      const repeatSeconds = normalizeRepeat(args['repeat_seconds'])
      const policy = parsePolicy(args['policy'])

      let recordId: string
      try {
        if (policy || tags) {
          const trigger: TriggerSpec = {
            kind: 'time',
            at: fireAt.toISOString(),
            repeat_seconds: repeatSeconds,
          }
          recordId = store.upsert({
            id: requestedId || null,
            message,
            trigger,
            policy,
            tags,
            maxActive: options?.engine?.config.maxActivePerRuntime,
          }).id
        } else {
          recordId = store.set(fireAt, message, repeatSeconds, requestedId || null).id
        }
      } catch (err) {
        if (err instanceof TriggerLimitError) {
          throw new Error(tr('tool_result.alarm.limit', { max: err.max }), { cause: err })
        }
        throw err
      }

      const mode = repeatSeconds
        ? tr('tool_result.alarm.repeat_set', { seconds: repeatSeconds })
        : tr('tool_result.alarm.once')
      return tr('tool_result.alarm.set', {
        id: recordId,
        time: shownTime,
        delay: String(Math.round(delaySeconds)),
        mode,
      })
    },
  }

  const listAlarms: Tool = {
    definition: {
      name: 'list_alarms',
      description: 'List pending alarms and triggers, optionally filtered by status or kind.',
      parameters: {
        type: 'object',
        properties: {
          status: { type: 'string', enum: ['active', 'paused', 'all'] },
          kind: { type: 'string', enum: TriggerKindSchema.options },
        },
        required: [],
      },
    },
    async execute(args) {
      const rawStatus = args['status']
      if (
        rawStatus !== undefined &&
        rawStatus !== 'active' &&
        rawStatus !== 'paused' &&
        rawStatus !== 'all'
      ) {
        throw new Error(tr('tool_result.alarm.invalid_filter', { error: String(rawStatus) }))
      }
      const rawKind = args['kind']
      let kind: TriggerKind | undefined
      if (rawKind !== undefined) {
        const parsedKind = TriggerKindSchema.safeParse(rawKind)
        if (!parsedKind.success) {
          throw new Error(tr('tool_result.alarm.invalid_filter', { error: String(rawKind) }))
        }
        kind = parsedKind.data
      }

      let records: TriggerRecord[]
      if (rawStatus === undefined) {
        records = store.listRecords({ status: 'all', kind }).filter(isLive)
      } else {
        records = store.listRecords({ status: rawStatus, kind })
      }
      if (records.length === 0) return tr('tool_result.alarm.none')

      const lines = [tr('tool_result.alarm.title')]
      for (const storedRecord of records) {
        // Never let a read path echo a secret: `http_poll` header values are
        // masked here, and webhook records only ever contain a token preview.
        const record = redactTriggerRecordForRead(storedRecord)
        if (record.trigger.kind === 'time' && record.state.status === 'active') {
          const repeatSeconds = record.trigger.repeat_seconds ?? null
          const mode = repeatSeconds
            ? tr('tool_result.alarm.repeat_list', { seconds: repeatSeconds })
            : tr('tool_result.alarm.once')
          lines.push(
            `- [${record.id}] ${formatAlarmTime(record.trigger_at ?? record.trigger.at)} | ${mode} | ${record.message}`,
          )
          continue
        }
        lines.push(
          tr('tool_result.alarm.trigger_line', {
            id: record.id,
            kind: record.trigger.kind,
            status: record.state.status,
            condition: describeTriggerSpec(record.trigger),
            message: record.message,
          }),
        )
      }
      return lines.join('\n')
    },
  }

  const cancelAlarm: Tool = {
    definition: {
      name: 'cancel_alarm',
      description: 'Cancel, pause, or resume an alarm or trigger by id.',
      parameters: {
        type: 'object',
        properties: {
          alarm_id: { type: 'string' },
          action: { type: 'string', enum: ['cancel', 'pause', 'resume'] },
        },
        required: ['alarm_id'],
      },
    },
    async execute(args) {
      const id = String(args['alarm_id'] ?? '').trim()
      const action = typeof args['action'] === 'string' ? args['action'] : 'cancel'
      switch (action) {
        case 'cancel':
          if (!store.cancel(id)) throw new Error(tr('tool_result.alarm.missing', { id }))
          return tr('tool_result.alarm.cancelled', { id })
        case 'pause':
          if (!store.pause(id)) throw new Error(tr('tool_result.alarm.missing', { id }))
          return tr('tool_result.alarm.paused', { id })
        case 'resume':
          if (!store.resume(id)) throw new Error(tr('tool_result.alarm.missing', { id }))
          return tr('tool_result.alarm.resumed', { id })
        default:
          throw new Error(tr('tool_result.common.unknown_action', { action }))
      }
    },
  }

  return [setAlarm, listAlarms, cancelAlarm]
}
