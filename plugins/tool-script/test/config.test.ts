import { describe, expect, it } from 'vitest'
import { toolScriptConfigSchema, TOOL_SCRIPT_DEFAULT_CONFIG } from '../src/index.js'

describe('tool script configuration', () => {
  it('supplies relaxed bounded defaults and supports unlimited call counts', () => {
    expect(toolScriptConfigSchema.validate(undefined)).toEqual({
      ok: true,
      value: TOOL_SCRIPT_DEFAULT_CONFIG,
    })
    expect(toolScriptConfigSchema.validate({ maxCalls: 0 })).toEqual({
      ok: true,
      value: { ...TOOL_SCRIPT_DEFAULT_CONFIG, maxCalls: 0 },
    })
  })
  it.each([
    [],
    'bad',
    { unknown: 1 },
    { maxCalls: -1 },
    { maxCalls: null },
    { maxCalls: 1.5 },
    { maxContentBlocks: -1 },
    { maxContentBlocks: 257 },
    { maxContentBytes: -1 },
    { maxContentBytes: 67108865 },
    { maxContentBytes: 1.5 },
    { maxConcurrency: 0 },
    { maxConcurrency: 257 },
    { maxTimeoutSeconds: Infinity },
    { defaultTimeoutSeconds: 301 },
    { maxTimeoutSeconds: 86401 },
    { maxRefusedCalls: 0 },
  ])('rejects invalid configuration %j', async (raw) => {
    expect((await toolScriptConfigSchema.validate(raw)).ok).toBe(false)
  })
})
