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
    // The env default only carries the stream channel's local-actor rule;
    // per-channel transparency lives on the channel descriptors.
    const defaults = agentSection({})
    expect(defaults['bubble_handoff_transparency_participant_matches']).toEqual([
      'coworker-desktop:*:local:*',
    ])
    expect(defaults['bubble_handoff_transparency_stream_transports']).toEqual(['websocket', 'sse'])

    const custom = agentSection({
      AGENT__BUBBLE_HANDOFF_TRANSPARENCY_PARTICIPANT_MATCHES: '["tg:*"]',
      AGENT__BUBBLE_HANDOFF_TRANSPARENCY_STREAM_TRANSPORTS: '[]',
    })
    expect(custom['bubble_handoff_transparency_participant_matches']).toEqual(['tg:*'])
    expect(custom['bubble_handoff_transparency_stream_transports']).toEqual([])

    // A malformed value falls back to the desktop-local default.
    const malformed = agentSection({
      AGENT__BUBBLE_HANDOFF_TRANSPARENCY_PARTICIPANT_MATCHES: 'tg:*',
    })
    expect(malformed['bubble_handoff_transparency_participant_matches']).toEqual([
      'coworker-desktop:*:local:*',
    ])
  })

  it('keeps the legacy desktop update admin token as an inherited fallback', () => {
    expect(desktopUpdatesSection({})).toEqual({ admin_token: '' })
    expect(desktopUpdatesSection({ DESKTOP_UPDATES__ADMIN_TOKEN: ' legacy-admin-token ' })).toEqual(
      { admin_token: 'legacy-admin-token' },
    )
    // Updater-specific settings are no longer part of the inherited configuration.
    expect(
      desktopUpdatesSection({
        DESKTOP_UPDATES__DIR: '/tmp/desktop_updates',
        DESKTOP_UPDATES__SYNC_SOURCES: '[{"id":"demo"}]',
        DESKTOP_UPDATES__SYNC_MAX_ASSET_BYTES: '1024',
      }),
    ).toEqual({ admin_token: '' })
  })
})
