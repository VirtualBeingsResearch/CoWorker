import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  buildSystemPrompt,
  deepMerge,
  deriveRelayPrivateKey,
  encodeRelayFrame,
  generateRelayCommunicationToken,
  isRelaySafeToken,
  loadAdminOverrides,
  loadIdentityDocument,
  loadRelayPublicKey,
  MarkdownAssetLoader,
  relayChallengePayload,
  RelayFrameDecoder,
  RelayFrameType,
  relayPublicKeyText,
  saveAdminOverrides,
  saveIdentityDocument,
  signRelayText,
  verifyRelayText,
} from '../src/index.js'

describe('Python-to-TS seamless compatibility (Assets, Relay E2E, Admin Overrides)', () => {
  const dirs: string[] = []

  afterEach(() => {
    while (dirs.length > 0) {
      const d = dirs.pop()
      if (d) rmSync(d, { recursive: true, force: true })
    }
  })

  it('loads Python SKILL.md + SKILL.en.md companion and builds system prompt', () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'coworker-assets-'))
    dirs.push(tmp)

    const skillDir = path.join(tmp, 'skills', 'demo')
    mkdirSync(skillDir, { recursive: true })
    writeFileSync(
      path.join(skillDir, 'SKILL.md'),
      '---\nname: demo-skill\ndescription: 中文描述\nversion: 1.0\n---\n中文正文',
      'utf8',
    )
    writeFileSync(
      path.join(skillDir, 'SKILL.en.md'),
      '---\ndescription: English description\n---\nEnglish body',
      'utf8',
    )

    const loader = new MarkdownAssetLoader(path.join(tmp, 'skills'), 'SKILL.md')
    const zh = loader.loadAll('zh-CN')
    expect(zh[0]?.description).toBe('中文描述')
    expect(zh[0]?.body).toBe('中文正文')

    const en = loader.loadAll('en')
    expect(en[0]?.description).toBe('English description')
    expect(en[0]?.body).toBe('English body')

    saveIdentityDocument(tmp, '# I am CoWorker')
    const idDoc = loadIdentityDocument(tmp)
    expect(idDoc.content).toBe('# I am CoWorker')

    const prompt = buildSystemPrompt({ identity: idDoc.content, skills: en })
    expect(prompt).toContain('# I am CoWorker')
    expect(prompt).toContain('demo-skill: English description')
  })

  it('derives deterministic Relay Ed25519 keys, signs/verifies, and decodes chunked binary frames', () => {
    const token = generateRelayCommunicationToken()
    expect(isRelaySafeToken(token)).toBe(true)
    expect(isRelaySafeToken('weak-token')).toBe(false)

    const priv = deriveRelayPrivateKey(token, 'cw_inst_12345678', 'auth')
    const pubText = relayPublicKeyText(priv)
    const pub = loadRelayPublicKey(pubText)

    const payload = relayChallengePayload('server', 'cw_inst_12345678', 'conn-1', 'nonce', 1, 9999)
    const sig = signRelayText(priv, payload)
    expect(verifyRelayText(pub, payload, sig)).toBe(true)
    expect(verifyRelayText(pub, `${payload}!`, sig)).toBe(false)

    // Binary frame round-trip across split TCP chunks
    const raw = encodeRelayFrame({
      kind: RelayFrameType.REQUEST_START,
      streamId: 42,
      payload: Buffer.from('{"method":"GET","path":"/status"}', 'utf8'),
    })
    const decoder = new RelayFrameDecoder()
    expect(decoder.feed(raw.subarray(0, 5))).toHaveLength(0)
    const decoded = decoder.feed(raw.subarray(5))
    expect(decoded).toHaveLength(1)
    expect(decoded[0]?.kind).toBe(RelayFrameType.REQUEST_START)
    expect(decoded[0]?.streamId).toBe(42)
    expect(decoded[0]?.payload.toString('utf8')).toContain('/status')
  })

  it('deep-merges and atomically persists Python-compatible admin_overrides.json', () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'coworker-overrides-'))
    dirs.push(tmp)

    const initial = deepMerge({}, { api: { port: 8000 }, llm: { default_provider: 'openai' } })
    saveAdminOverrides(tmp, initial)
    const next = deepMerge(loadAdminOverrides(tmp), { llm: { default_model: 'gpt-4o' } })
    saveAdminOverrides(tmp, next)

    const reloaded = loadAdminOverrides(tmp) as {
      api: { port: number }
      llm: { default_provider: string; default_model: string }
    }
    expect(reloaded.api.port).toBe(8000)
    expect(reloaded.llm.default_provider).toBe('openai')
    expect(reloaded.llm.default_model).toBe('gpt-4o')
  })
})
