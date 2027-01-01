import assert from 'node:assert/strict'
import test from 'node:test'

import { activityStateFromEvents } from '../src/lib/runtimeFeed.ts'

test('uses activity_kind metadata from runtime tool call events', () => {
  assert.equal(
    activityStateFromEvents([
      { type: 'tool_call', id: 'c1', name: 'custom_plugin_probe', activity_kind: 'explore' },
    ]).state,
    'exploring',
  )
  assert.equal(
    activityStateFromEvents([
      { type: 'tool_call', id: 'c2', name: 'custom_communicator', activity_kind: 'communicate' },
    ]).state,
    'communicating',
  )
  assert.equal(
    activityStateFromEvents([
      { type: 'tool_call', id: 'c3', name: 'custom_sleeper', activity_kind: 'sleep' },
    ]).state,
    'sleeping',
  )
})

test('falls back only to historical sleep and communicate tool names', () => {
  assert.equal(
    activityStateFromEvents([{ type: 'tool_call', id: 'c1', name: 'sleep' }]).state,
    'sleeping',
  )
  assert.equal(
    activityStateFromEvents([{ type: 'tool_call', id: 'c2', name: 'communicate' }]).state,
    'communicating',
  )
  // Historical plugin tool names without metadata no longer drive activity; the call is generic thinking.
  assert.equal(
    activityStateFromEvents([{ type: 'tool_call', id: 'c3', name: 'search_web' }]).state,
    'thinking',
  )
})

test('ignores resolved tool calls and prefers the latest unresolved metadata', () => {
  assert.equal(
    activityStateFromEvents([
      { type: 'tool_call', id: 'c1', name: 'probe', activity_kind: 'explore' },
      { type: 'tool_result', id: 'c1', name: 'probe' },
      { type: 'tool_call', id: 'c2', name: 'probe', activity_kind: 'sleep' },
    ]).state,
    'sleeping',
  )
})
