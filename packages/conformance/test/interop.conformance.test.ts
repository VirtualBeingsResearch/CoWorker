import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { decryptWeixinMedia, encryptWeixinMedia } from '@coworker/plugin-channel-weixin'
import { Identity, SystemPromptBuilder } from '@coworker/core'
import {
  deriveRelayPrivateKey,
  encodeRelayFrame,
  generateRelayCommunicationToken,
  loadRelayPublicKey,
  relayChallengePayload,
  RelayFrameDecoder,
  RelayFrameType,
  relayPublicKeyText,
  signRelayText,
  verifyRelayText,
} from '@coworker/plugin-net-relay'

describe('Wire Protocol & Format Conformance', () => {
  it('derives deterministic Relay Ed25519 keys, signs/verifies challenges, and codecs binary frames cleanly', () => {
    const token = generateRelayCommunicationToken()
    expect(token.startsWith('cwct_v1_')).toBe(true)
    const priv1 = deriveRelayPrivateKey(token, 'cw_interop_01', 'auth')
    const priv2 = deriveRelayPrivateKey(token, 'cw_interop_01', 'auth')
    const pubText = relayPublicKeyText(priv1)
    expect(pubText).toBe(relayPublicKeyText(priv2))

    const payload = relayChallengePayload(
      'server',
      'cw_interop_01',
      'conn-9',
      'nonce-xyz',
      7,
      1900000000,
    )
    expect(payload).toBe(
      'coworker-relay-v1\nserver\ncw_interop_01\nconn-9\nnonce-xyz\n7\n1900000000',
    )

    const sig = signRelayText(priv1, payload)
    const loadedPub = loadRelayPublicKey(pubText)
    expect(verifyRelayText(loadedPub, payload, sig)).toBe(true)
    expect(verifyRelayText(loadedPub, `${payload}!`, sig)).toBe(false)

    const encoded = encodeRelayFrame({
      kind: RelayFrameType.REQUEST_START,
      streamId: 12345,
      payload: Buffer.from('{"ok":true}', 'utf8'),
    })
    const decoded = new RelayFrameDecoder().feed(encoded)
    expect(decoded).toHaveLength(1)
    expect(decoded[0]?.kind).toBe(RelayFrameType.REQUEST_START)
    expect(decoded[0]?.streamId).toBe(12345)
    expect(decoded[0]?.payload.toString('utf8')).toBe('{"ok":true}')
  })

  it('encrypts/decrypts Weixin AES-128-ECB CDN media with PKCS#7 padding deterministically', () => {
    const key = Buffer.from('00112233445566778899aabbccddeeff', 'hex')
    const plaintext = '中文微信图片与Emoji🚀payload!'
    const cipher = encryptWeixinMedia(Buffer.from(plaintext, 'utf8'), key)
    expect(cipher.length % 16).toBe(0)
    expect(decryptWeixinMedia(cipher, key).toString('utf8')).toBe(plaintext)
  })

  it('builds required CoWorker SystemPrompt sections (IDENTITY, INSTINCTS, GUIDELINES, LANGUAGE_POLICY)', () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'coworker-prompt-conf-'))
    try {
      const id = new Identity(path.join(tmp, 'identity'))
      id.update({
        name: '小助手',
        current_location: '中国 · 广东 · 广州市',
        personality: '真诚、好奇、务实。',
      })
      const builder = new SystemPromptBuilder({
        identity: id,
        thinkingPath: path.join(tmp, 'thinking.md'),
        locale: 'zh-CN',
      })
      const sections = Object.fromEntries(
        builder.sectionPreviews().map((s) => [s.name, s.full_text]),
      )
      for (const section of ['IDENTITY', 'INSTINCTS', 'GUIDELINES', 'LANGUAGE_POLICY']) {
        expect(sections[section]).toBeTruthy()
      }
      expect(sections['IDENTITY']).toContain('小助手')
      expect(sections['IDENTITY']).toContain('中国 · 广东 · 广州市')
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})
