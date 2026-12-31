import assert from 'node:assert/strict'
import test from 'node:test'

import { hasCoreKey, lookupEnglishByChinese } from './helpers/i18nTestCatalog.mjs'
import {
  TRIGGER_COMMAND_MODE_LABEL,
  TRIGGER_FILE_EVENT_LABEL,
  TRIGGER_HTTP_MODE_LABEL,
  TRIGGER_KIND_LABEL,
  TRIGGER_KINDS,
  TRIGGER_LIFECYCLE_EVENT_LABEL,
  TRIGGER_MATCH_MODE_LABEL,
  TRIGGER_OUTSIDE_POLICY_LABEL,
  TRIGGER_PROBE_LANGUAGE_LABEL,
  TRIGGER_STATUS_FILTER_LABEL,
  TRIGGER_STATUS_LABEL,
  TRIGGER_WEEKDAY_LABEL,
  buildTriggerCreatePayload,
  createTriggerDraft,
  filterTriggers,
  parseHeaderLines,
  sortTriggers,
  toLocalDateTimeInput,
  triggerActionState,
  triggerConditionParts,
  triggerKindOf,
  triggerPolicyParts,
  triggerRuntimeFacts,
  triggerRuntimeParts,
  triggerStatusOf,
  triggerStatusPatch,
  withTriggerKind,
} from '../src/admin/triggers.ts'

const NOW = new Date('2026-01-02T03:04:05.000Z')
const FUTURE = '2030-01-02T09:30'
const FUTURE_ISO = new Date(FUTURE).toISOString()

function record(trigger, overrides = {}) {
  return {
    id: 'alarm_demo',
    message: 'demo trigger',
    trigger,
    policy: {
      max_fires: 1,
      expires_at: null,
      on_expire: 'silent',
      cooldown_seconds: null,
      debounce_ms: null,
      active_window: null,
    },
    state: {
      status: 'active',
      fire_count: 0,
      last_fired_at: null,
      next_fire_at: null,
      cooldown_until: null,
    },
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
    ...overrides,
  }
}

function draftFor(kind) {
  const draft = createTriggerDraft(kind, NOW)
  draft.message = 'wake me'
  return draft
}

const SAMPLES = {
  time: { kind: 'time', at: '2030-01-02T09:30:00.000Z', repeat_seconds: 3600 },
  cron: { kind: 'cron', expression: '0 9 * * 1-5', timezone: 'Asia/Shanghai' },
  message: {
    kind: 'message',
    participant_id: 'telegram:42',
    conversation_id: 'conv-1',
    source: 'telegram',
    pattern: 'deploy',
    match_mode: 'regex',
    case_insensitive: false,
  },
  no_reply: {
    kind: 'no_reply',
    participant_id: 'wecom:alice',
    conversation_id: 'conv-2',
    deadline_at: '2030-01-02T09:30:00.000Z',
  },
  idle: { kind: 'idle', idle_seconds: 3600, scope: 'participant', participant_id: 'telegram:42' },
  lifecycle: {
    kind: 'lifecycle',
    event: 'task_status',
    target_id: 'task_1',
    target_statuses: ['completed', 'cancelled'],
  },
  file: {
    kind: 'file',
    paths: ['reports/', 'data/import.json'],
    events: ['create', 'modify'],
    content_pattern: 'ready',
    match_mode: 'contains',
  },
  webhook: {
    kind: 'webhook',
    token_hash: 'a'.repeat(64),
    token_preview: 'whk_demo...',
    label: 'github-ci',
    payload_pattern: 'push',
  },
  http_poll: {
    kind: 'http_poll',
    url: 'https://example.invalid/health',
    method: 'POST',
    headers: { Authorization: '***', Accept: 'application/json' },
    body: '{"ping":true}',
    interval_seconds: 300,
    mode: 'match',
    expect: '200',
    extract: { status_code: true },
    edge_triggered: true,
  },
  command_probe: {
    kind: 'command_probe',
    language: 'node',
    command: 'node -e "console.log(1)"',
    interval_seconds: 300,
    mode: 'stdout_match',
    expect_pattern: '1',
    edge_triggered: true,
  },
}

test('names every kind, status, and enum in both catalogs', () => {
  const labels = [
    ...Object.values(TRIGGER_KIND_LABEL),
    ...Object.values(TRIGGER_STATUS_LABEL),
    ...Object.values(TRIGGER_STATUS_FILTER_LABEL),
    ...Object.values(TRIGGER_MATCH_MODE_LABEL),
    ...Object.values(TRIGGER_LIFECYCLE_EVENT_LABEL),
    ...Object.values(TRIGGER_FILE_EVENT_LABEL),
    ...Object.values(TRIGGER_HTTP_MODE_LABEL),
    ...Object.values(TRIGGER_COMMAND_MODE_LABEL),
    ...Object.values(TRIGGER_OUTSIDE_POLICY_LABEL),
    ...Object.values(TRIGGER_PROBE_LANGUAGE_LABEL),
    ...TRIGGER_WEEKDAY_LABEL,
  ]
  for (const label of labels) {
    if (/[\u3400-\u9fff]/.test(label)) {
      assert.ok(lookupEnglishByChinese(label), `missing English label: ${label}`)
    } else if (/^[a-z][a-z0-9_]*\.[a-z0-9_]+$/.test(label)) {
      assert.ok(hasCoreKey(label), `missing locale key: ${label}`)
    }
  }
  for (const kind of TRIGGER_KINDS) {
    assert.ok(TRIGGER_KIND_LABEL[kind], `kind ${kind}`)
    assert.ok(SAMPLES[kind], `sample ${kind}`)
  }
  // The form and action copy lives beside the dynamic labels, so a key parity
  // failure here means the trigger surface would fall back to Chinese.
  for (const key of [
    '触发器与守候',
    '触发器状态',
    '触发器类型',
    '全部类型',
    '新建触发器',
    '触发器消息',
    '暂停',
    '恢复',
    '测试',
    '标签（逗号分隔）',
    '触发时间',
    'Cron 表达式',
    '参与者 ID',
    '截止时间',
    '静默秒数',
    '生命周期事件',
    '文件变更类型',
    '监控路径（每行一个，或用逗号分隔）',
    '请求 URL',
    '请求头（每行一个 Name: Value）',
    '请求体（仅 POST）',
    '轮询间隔（秒）',
    '判定模式',
    '探针语言',
    '命令',
    '策略',
    '最大触发次数',
    '过期时间（可选）',
    '限制生效时段',
    '生效星期',
    'Webhook 已创建',
    'Webhook 地址',
    'Webhook Token',
    '复制文本',
    '我已保存，关闭',
    '正在守候 {{count}} 个触发器',
    '最近错误：{{error}}',
  ]) {
    assert.ok(lookupEnglishByChinese(key), `missing English copy: ${key}`)
  }
})

test('summarizes all ten trigger kinds without secrets or Chinese in English', () => {
  for (const kind of TRIGGER_KINDS) {
    const parts = triggerConditionParts(record(SAMPLES[kind]))
    assert.ok(parts.length > 0, `condition summary for ${kind}`)
    for (const part of parts) {
      if (/[\u3400-\u9fff]/.test(part.text)) {
        assert.ok(lookupEnglishByChinese(part.text), `missing English summary: ${part.text}`)
      }
    }
  }

  assert.match(
    triggerConditionParts(record(SAMPLES.cron))
      .map((part) => part.text)
      .join('|'),
    /triggers\.cron_expression_expression/,
  )
  assert.match(
    triggerConditionParts(record(SAMPLES.message))
      .map((part) => part.text)
      .join('|'),
    /triggers\.matching_text_pattern/,
  )
  assert.match(
    triggerConditionParts(record(SAMPLES.file))
      .map((part) => part.text)
      .join('|'),
    /triggers\.watched_paths_paths/,
  )
  const webhookSummary = triggerConditionParts(record(SAMPLES.webhook))
  assert.equal(
    webhookSummary.some((part) => part.values?.preview === 'whk_demo...'),
    true,
  )
  assert.equal(
    webhookSummary.some((part) => part.text.includes('token_hash')),
    false,
  )
  const httpSummary = triggerConditionParts(record(SAMPLES.http_poll))
  assert.ok(httpSummary.some((part) => part.text === 'triggers.sensitive_headers_redacted_names'))
  assert.ok(httpSummary.some((part) => part.text === 'triggers.edge_triggered_only'))
  assert.ok(httpSummary.some((part) => part.text === 'triggers.request_body_bytes_bytes'))
})

test('keeps a legacy alarm readable without a v2 trigger segment', () => {
  const legacy = {
    id: 'alarm_legacy',
    message: 'legacy reminder',
    trigger_at: '2030-01-02T09:30:00.000Z',
    fire_at: '2030-01-02T09:30:00.000Z',
    repeat_seconds: 86400,
    fired: false,
  }
  assert.equal(triggerKindOf(legacy), 'time')
  assert.equal(triggerStatusOf(legacy), 'active')
  const parts = triggerConditionParts(legacy)
  assert.ok(parts.some((part) => part.text === 'triggers.fires_at_time'))
  assert.ok(parts.some((part) => part.text === 'triggers.repeats_every_amount_days'))
  assert.equal(triggerRuntimeFacts(legacy).fireCount, 0)
})

test('filters by status and kind and treats error as still live', () => {
  const active = record(SAMPLES.time, { id: 'alarm_active' })
  const error = record(SAMPLES.http_poll, {
    id: 'alarm_error',
    state: {
      ...active.state,
      status: 'error',
      probe: { last_error: 'boom', consecutive_errors: 3 },
    },
  })
  const paused = record(SAMPLES.cron, {
    id: 'alarm_paused',
    state: { ...active.state, status: 'paused' },
  })
  const fired = record(SAMPLES.message, {
    id: 'alarm_fired',
    state: { ...active.state, status: 'fired', fire_count: 1 },
  })
  const records = [paused, fired, error, active]

  assert.deepEqual(
    filterTriggers(records, 'active', 'all')
      .map((item) => item.id)
      .sort(),
    ['alarm_active', 'alarm_error'],
  )
  assert.deepEqual(
    filterTriggers(records, 'paused', 'all').map((item) => item.id),
    ['alarm_paused'],
  )
  assert.equal(filterTriggers(records, 'all', 'all').length, 4)
  assert.deepEqual(
    filterTriggers(records, 'all', 'cron').map((item) => item.id),
    ['alarm_paused'],
  )
  assert.deepEqual(
    filterTriggers(records, 'all', 'http_poll').map((item) => item.id),
    ['alarm_error'],
  )
})

test('orders the soonest scheduled trigger first and event triggers last', () => {
  const later = record(SAMPLES.time, {
    id: 'later',
    state: {
      status: 'active',
      fire_count: 0,
      last_fired_at: null,
      next_fire_at: '2030-02-01T00:00:00.000Z',
      cooldown_until: null,
    },
  })
  const sooner = record(SAMPLES.time, {
    id: 'sooner',
    state: {
      status: 'active',
      fire_count: 0,
      last_fired_at: null,
      next_fire_at: '2030-01-01T00:00:00.000Z',
      cooldown_until: null,
    },
  })
  const eventOnly = record(SAMPLES.message, { id: 'event' })
  assert.deepEqual(
    sortTriggers([later, eventOnly, sooner]).map((item) => item.id),
    ['sooner', 'later', 'event'],
  )
})

test('derives runtime facts and flags a failing probe', () => {
  const failing = record(SAMPLES.http_poll, {
    policy: {
      max_fires: 5,
      expires_at: null,
      on_expire: 'silent',
      cooldown_seconds: null,
      debounce_ms: null,
      active_window: null,
    },
    state: {
      status: 'error',
      fire_count: 3,
      last_fired_at: '2030-01-01T00:00:00.000Z',
      next_fire_at: '2030-01-01T00:05:00.000Z',
      cooldown_until: '2030-01-01T00:06:00.000Z',
      probe: { last_error: 'timeout', consecutive_errors: 4 },
    },
  })
  const facts = triggerRuntimeFacts(failing)
  assert.equal(facts.fireCount, 3)
  assert.equal(facts.maxFires, 5)
  assert.equal(facts.lastError, 'timeout')
  assert.equal(facts.consecutiveErrors, 4)
  assert.equal(facts.failing, true)
  assert.ok(
    triggerRuntimeParts(failing).some(
      (part) => part.text === 'triggers.fired_count_times_limit_max',
    ),
  )
  assert.ok(
    triggerRuntimeParts(failing).some((part) => part.text === 'triggers.cooling_down_until_time'),
  )
})

test('builds a time payload with a normalized ISO timestamp and repeat', () => {
  const draft = draftFor('time')
  draft.at = FUTURE
  draft.repeat_seconds = '3600'
  draft.tags = 'demo, follow-up, demo'
  const result = buildTriggerCreatePayload(draft, NOW)
  assert.equal(result.ok, true)
  assert.equal(result.payload.message, 'wake me')
  assert.deepEqual(result.payload.trigger, { kind: 'time', at: FUTURE_ISO, repeat_seconds: 3600 })
  assert.deepEqual(result.payload.tags, ['demo', 'follow-up'])
})

test('builds cron, message, no-reply, idle, and lifecycle payloads', () => {
  const cron = draftFor('cron')
  cron.cron_expression = '*/5 * * * *'
  cron.cron_timezone = 'Asia/Shanghai'
  let result = buildTriggerCreatePayload(cron, NOW)
  assert.equal(result.ok, true)
  assert.deepEqual(result.payload.trigger, {
    kind: 'cron',
    expression: '*/5 * * * *',
    timezone: 'Asia/Shanghai',
  })

  const message = draftFor('message')
  message.participant_id = 'telegram:42'
  message.conversation_id = 'conv-1'
  message.source = 'telegram'
  message.pattern = 'deploy'
  message.match_mode = 'regex'
  message.case_insensitive = false
  result = buildTriggerCreatePayload(message, NOW)
  assert.equal(result.ok, true)
  assert.deepEqual(result.payload.trigger, {
    kind: 'message',
    participant_id: 'telegram:42',
    conversation_id: 'conv-1',
    source: 'telegram',
    pattern: 'deploy',
    match_mode: 'regex',
    case_insensitive: false,
  })

  const noReply = draftFor('no_reply')
  noReply.participant_id = 'wecom:alice'
  noReply.conversation_id = 'conv-2'
  noReply.deadline_at = FUTURE
  result = buildTriggerCreatePayload(noReply, NOW)
  assert.equal(result.ok, true)
  assert.deepEqual(result.payload.trigger, {
    kind: 'no_reply',
    participant_id: 'wecom:alice',
    deadline_at: FUTURE_ISO,
    conversation_id: 'conv-2',
  })

  const idle = draftFor('idle')
  idle.idle_seconds = '900'
  idle.idle_scope = 'participant'
  idle.participant_id = 'telegram:42'
  result = buildTriggerCreatePayload(idle, NOW)
  assert.equal(result.ok, true)
  assert.deepEqual(result.payload.trigger, {
    kind: 'idle',
    idle_seconds: 900,
    scope: 'participant',
    participant_id: 'telegram:42',
  })

  const lifecycle = draftFor('lifecycle')
  lifecycle.lifecycle_event = 'bubble_terminal'
  lifecycle.target_id = 'bbl_1'
  lifecycle.target_statuses = 'done, error, done'
  result = buildTriggerCreatePayload(lifecycle, NOW)
  assert.equal(result.ok, true)
  assert.deepEqual(result.payload.trigger, {
    kind: 'lifecycle',
    event: 'bubble_terminal',
    target_id: 'bbl_1',
    target_statuses: ['done', 'error'],
  })
})

test('builds file, webhook, http_poll, and command_probe payloads', () => {
  const file = draftFor('file')
  file.file_paths = 'reports/\ndata/import.json, reports/'
  file.file_events = ['create', 'delete']
  file.content_pattern = 'ready.*now'
  file.match_mode = 'regex'
  let result = buildTriggerCreatePayload(file, NOW)
  assert.equal(result.ok, true)
  assert.deepEqual(result.payload.trigger, {
    kind: 'file',
    paths: ['reports/', 'data/import.json'],
    events: ['create', 'delete'],
    content_pattern: 'ready.*now',
    match_mode: 'regex',
  })

  const webhook = draftFor('webhook')
  webhook.webhook_label = 'github-ci'
  webhook.payload_pattern = 'push'
  result = buildTriggerCreatePayload(webhook, NOW)
  assert.equal(result.ok, true)
  assert.deepEqual(result.payload.trigger, {
    kind: 'webhook',
    label: 'github-ci',
    payload_pattern: 'push',
  })

  const http = draftFor('http_poll')
  http.http_url = 'https://example.invalid/graphql'
  http.http_method = 'POST'
  http.http_headers = 'Authorization: Bearer ${DEMO_TOKEN}\nAccept: application/json'
  http.http_body = '{"query":"demo"}'
  http.http_interval_seconds = '300'
  http.http_mode = 'match'
  http.http_expect = '200'
  http.http_extract_status = true
  http.http_extract_json_path = 'data.status'
  http.http_edge_triggered = true
  result = buildTriggerCreatePayload(http, NOW)
  assert.equal(result.ok, true)
  assert.deepEqual(result.payload.trigger, {
    kind: 'http_poll',
    url: 'https://example.invalid/graphql',
    method: 'POST',
    interval_seconds: 300,
    mode: 'match',
    edge_triggered: true,
    headers: {
      Authorization: 'Bearer ${DEMO_TOKEN}',
      Accept: 'application/json',
    },
    expect: '200',
    extract: { status_code: true, json_path: 'data.status' },
    body: '{"query":"demo"}',
  })

  const command = draftFor('command_probe')
  command.probe_language = 'python'
  command.probe_command = 'python -c "print(1)"'
  command.probe_interval_seconds = '60'
  command.probe_mode = 'exit_code'
  command.probe_expect_exit_code = '0'
  command.probe_edge_triggered = false
  result = buildTriggerCreatePayload(command, NOW)
  assert.equal(result.ok, true)
  assert.deepEqual(result.payload.trigger, {
    kind: 'command_probe',
    language: 'python',
    command: 'python -c "print(1)"',
    interval_seconds: 60,
    mode: 'exit_code',
    edge_triggered: false,
    expect_exit_code: 0,
  })
})

test('drops a GET body and rejects malformed headers', () => {
  const http = draftFor('http_poll')
  http.http_url = 'https://example.invalid/health'
  http.http_method = 'GET'
  http.http_body = '{"ignored":true}'
  http.http_headers = 'Authorization: ${TOKEN}\nX-Trace: demo'
  let result = buildTriggerCreatePayload(http, NOW)
  assert.equal(result.ok, true)
  assert.equal('body' in result.payload.trigger, false)
  assert.deepEqual(result.payload.trigger.headers, {
    Authorization: '${TOKEN}',
    'X-Trace': 'demo',
  })

  const malformed = parseHeaderLines('NoColonHere')
  assert.equal(malformed.errors[0].text, 'triggers.a_header_must_use_the_name_value_format_line')
  assert.equal(
    parseHeaderLines('Host: example.invalid').errors[0].text,
    'triggers.the_header_name_cannot_be_set_by_a_trigger',
  )
  assert.equal(
    parseHeaderLines('Bad Name: value').errors[0].text,
    'triggers.invalid_header_name_name',
  )

  http.http_headers = 'NoColonHere'
  result = buildTriggerCreatePayload(http, NOW)
  assert.equal(result.ok, false)
  assert.equal(result.error.text, 'triggers.a_header_must_use_the_name_value_format_line')
})

test('normalizes the optional policy gate', () => {
  const draft = draftFor('cron')
  draft.cron_expression = '0 9 * * *'
  draft.policy_enabled = true
  draft.max_fires = 'unlimited'
  draft.expires_at = '2030-06-01T00:00'
  draft.on_expire = 'fire'
  draft.cooldown_seconds = '60'
  draft.debounce_ms = '250'
  draft.window_enabled = true
  draft.window_start = '09:00'
  draft.window_end = '21:00'
  draft.window_timezone = 'Asia/Shanghai'
  draft.window_days = [1, 3, 1]
  draft.window_outside_policy = 'defer'
  const result = buildTriggerCreatePayload(draft, NOW)
  assert.equal(result.ok, true)
  assert.deepEqual(result.payload.policy, {
    max_fires: null,
    expires_at: new Date('2030-06-01T00:00').toISOString(),
    on_expire: 'fire',
    cooldown_seconds: 60,
    debounce_ms: 250,
    active_window: {
      start: '09:00',
      end: '21:00',
      outside_policy: 'defer',
      timezone: 'Asia/Shanghai',
      days: [1, 3],
    },
  })

  draft.policy_enabled = false
  const withoutPolicy = buildTriggerCreatePayload(draft, NOW)
  assert.equal(withoutPolicy.ok, true)
  assert.equal(withoutPolicy.payload.policy, undefined)
})

test('explains invalid payloads inline', () => {
  const missingMessage = draftFor('time')
  missingMessage.message = '  '
  assert.equal(
    buildTriggerCreatePayload(missingMessage, NOW).error.text,
    'triggers.enter_a_trigger_message',
  )

  const past = draftFor('time')
  past.at = '2020-01-01T09:00'
  assert.equal(
    buildTriggerCreatePayload(past, NOW).error.text,
    'triggers.the_trigger_time_must_be_in_the_future',
  )

  const shortInterval = draftFor('http_poll')
  shortInterval.http_url = 'https://example.invalid/health'
  shortInterval.http_interval_seconds = '10'
  assert.deepEqual(buildTriggerCreatePayload(shortInterval, NOW).error, {
    text: 'triggers.the_poll_interval_must_be_at_least_min_seconds',
    values: { min: 30 },
  })

  const noExpectation = draftFor('http_poll')
  noExpectation.http_url = 'https://example.invalid/health'
  noExpectation.http_mode = 'match'
  assert.equal(
    buildTriggerCreatePayload(noExpectation, NOW).error.text,
    'triggers.match_mode_needs_an_expected_value',
  )

  const badRegex = draftFor('message')
  badRegex.pattern = '('
  badRegex.match_mode = 'regex'
  assert.equal(
    buildTriggerCreatePayload(badRegex, NOW).error.text,
    'triggers.invalid_regular_expression_error',
  )

  const noCommand = draftFor('command_probe')
  assert.equal(
    buildTriggerCreatePayload(noCommand, NOW).error.text,
    'triggers.enter_a_probe_command',
  )

  const noPaths = draftFor('file')
  assert.equal(
    buildTriggerCreatePayload(noPaths, NOW).error.text,
    'triggers.enter_at_least_one_watched_path',
  )
})

test('keeps the shared draft when switching kinds and reports actions', () => {
  const draft = draftFor('time')
  draft.message = 'keep me'
  draft.tags = 'demo'
  draft.policy_enabled = true
  draft.max_fires = '3'
  draft.window_days = [2]
  const switched = withTriggerKind(draft, 'file', NOW)
  assert.equal(switched.kind, 'file')
  assert.equal(switched.message, 'keep me')
  assert.equal(switched.tags, 'demo')
  assert.equal(switched.policy_enabled, true)
  assert.equal(switched.max_fires, '3')
  assert.deepEqual(switched.window_days, [2])
  assert.deepEqual(switched.file_events, ['create', 'modify'])

  assert.deepEqual(triggerStatusPatch('paused'), { status: 'paused' })
  const active = record(SAMPLES.time)
  assert.deepEqual(triggerActionState(active), {
    disabled: false,
    pause: true,
    resume: false,
    test: true,
    delete: true,
  })
  const archived = triggerActionState(active, true)
  assert.equal(archived.disabled, true)
  assert.equal(archived.pause, true)
  assert.equal(archived.resume, false)
})

test('formats local datetime inputs and every policy fragment', () => {
  assert.equal(toLocalDateTimeInput(new Date(2030, 0, 2, 9, 5)), '2030-01-02T09:05')

  const withPolicy = record(SAMPLES.cron, {
    policy: {
      max_fires: null,
      expires_at: '2030-06-01T00:00:00.000Z',
      on_expire: 'fire',
      cooldown_seconds: 60,
      debounce_ms: 250,
      active_window: {
        start: '09:00',
        end: '21:00',
        timezone: 'Asia/Shanghai',
        days: [1, 3],
        outside_policy: 'defer',
      },
    },
  })
  const texts = triggerPolicyParts(withPolicy).map((part) => part.text)
  assert.deepEqual(texts, [
    'triggers.unlimited_fires',
    'triggers.expires_at_time',
    'triggers.fire_once_on_expiry',
    'triggers.cooldown_seconds_seconds',
    'triggers.debounce_milliseconds_ms',
    'triggers.active_window_start_end',
    'triggers.window_timezone_timezone',
    'triggers.active_weekdays',
    'triggers.monday',
    'triggers.wednesday',
    'triggers.defer_into_the_window',
  ])
  for (const text of texts) {
    if (/[\u3400-\u9fff]/.test(text))
      assert.ok(lookupEnglishByChinese(text), `missing English: ${text}`)
  }
})
