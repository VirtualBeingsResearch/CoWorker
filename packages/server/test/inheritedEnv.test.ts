import { describe, expect, it } from 'vitest'
import { loadConfig } from '@coworker/core'
import { buildInheritedConfig } from '../src/adminConfigSnapshot.js'

type Section = Record<string, unknown>

function agentSection(env: NodeJS.ProcessEnv): Section {
  return buildInheritedConfig(loadConfig(env), '', env)['agent'] as Section
}

function desktopUpdatesSection(env: NodeJS.ProcessEnv): Section {
  return buildInheritedConfig(loadConfig(env), '', env)['desktop_updates'] as Section
}

describe('documented environment variables reach the inherited configuration', () => {
  it('reads the interaction log rotation size and falls back to the default', () => {
    expect(agentSection({})['interaction_log_rotation_bytes']).toBe(50 * 1024 * 1024)
    expect(
      agentSection({ AGENT__INTERACTION_LOG_ROTATION_BYTES: '10485760' })[
        'interaction_log_rotation_bytes'
      ],
    ).toBe(10485760)
    // Zero disables rotation; a malformed value keeps the default.
    expect(
      agentSection({ AGENT__INTERACTION_LOG_ROTATION_BYTES: '0' })[
        'interaction_log_rotation_bytes'
      ],
    ).toBe(0)
    expect(
      agentSection({ AGENT__INTERACTION_LOG_ROTATION_BYTES: 'ten mb' })[
        'interaction_log_rotation_bytes'
      ],
    ).toBe(50 * 1024 * 1024)
  })

  it('reads the bubble handoff transparency matchers as JSON lists', () => {
    const defaults = agentSection({})
    expect(defaults['bubble_handoff_transparency_participant_matches']).toContain('tg:*')
    expect(defaults['bubble_handoff_transparency_stream_transports']).toEqual(['websocket', 'sse'])

    const custom = agentSection({
      AGENT__BUBBLE_HANDOFF_TRANSPARENCY_PARTICIPANT_MATCHES: '["tg:*"]',
      AGENT__BUBBLE_HANDOFF_TRANSPARENCY_STREAM_TRANSPORTS: '[]',
    })
    expect(custom['bubble_handoff_transparency_participant_matches']).toEqual(['tg:*'])
    expect(custom['bubble_handoff_transparency_stream_transports']).toEqual([])

    const malformed = agentSection({
      AGENT__BUBBLE_HANDOFF_TRANSPARENCY_PARTICIPANT_MATCHES: 'tg:*',
    })
    expect(malformed['bubble_handoff_transparency_participant_matches']).toContain('tg:*')
  })

  it('reads the desktop update sync limits and sources', () => {
    const defaults = desktopUpdatesSection({})
    expect(defaults['sync_sources']).toEqual([])
    expect(defaults['sync_max_asset_bytes']).toBe(2 * 1024 * 1024 * 1024)
    expect(defaults['sync_max_run_bytes']).toBe(4 * 1024 * 1024 * 1024)

    const configured = desktopUpdatesSection({
      DESKTOP_UPDATES__SYNC_MAX_ASSET_BYTES: '1024',
      DESKTOP_UPDATES__SYNC_MAX_RUN_BYTES: '4096',
      DESKTOP_UPDATES__SYNC_SOURCES: '[{"id":"demo","name":"Demo"}]',
    })
    expect(configured['sync_max_asset_bytes']).toBe(1024)
    expect(configured['sync_max_run_bytes']).toBe(4096)
    expect(configured['sync_sources']).toEqual([{ id: 'demo', name: 'Demo' }])

    const malformed = desktopUpdatesSection({
      DESKTOP_UPDATES__SYNC_MAX_ASSET_BYTES: '-5',
      DESKTOP_UPDATES__SYNC_SOURCES: '{"id":"demo"}',
    })
    expect(malformed['sync_max_asset_bytes']).toBe(2 * 1024 * 1024 * 1024)
    expect(malformed['sync_sources']).toEqual([])
  })
})
