import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { decryptWeixinMedia, encryptWeixinMedia } from '@coworker/channels'
import {
  deriveRelayPrivateKey,
  encodeRelayFrame,
  generateRelayCommunicationToken,
  Identity,
  loadRelayPublicKey,
  relayChallengePayload,
  RelayFrameDecoder,
  RelayFrameType,
  relayPublicKeyText,
  signRelayText,
  SystemPromptBuilder,
  verifyRelayText,
} from '@coworker/core'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..')

function runPythonJson<T>(script: string, env: Record<string, string> = {}): T {
  const stdout = execFileSync('uv', ['run', '--frozen', 'python', '-c', script], {
    cwd: repoRoot,
    env: { ...process.env, COWORKER_IGNORE_DOTENV: '1', ...env },
    encoding: 'utf8',
    windowsHide: true,
  })
  return JSON.parse(stdout.trim()) as T
}

const hasUv = (() => {
  try {
    execFileSync('uv', ['--version'], { stdio: 'ignore', windowsHide: true })
    return true
  } catch {
    return false
  }
})()

describe.skipIf(!hasUv)('Cross-Runtime Byte-Level Interop (Real Python <-> TS)', () => {
  it('derives byte-for-byte identical Relay Ed25519 keys and mutually verifies signatures', () => {
    const pyOut = runPythonJson<{
      token: string
      pub: string
      payload: string
      sig: string
      frame_hex: string
    }>(`
import json
from coworker.relay.crypto import (
    generate_communication_token, private_key, public_key_text,
    challenge_payload, sign_text,
)
from coworker.relay.protocol import Frame, FrameType

token = generate_communication_token()
priv = private_key(token, "cw_interop_01", "auth")
pub = public_key_text(priv)
payload = challenge_payload("server", "cw_interop_01", "conn-9", "nonce-xyz", 7, 1900000000)
sig = sign_text(priv, payload)
frame_bytes = Frame(kind=FrameType.REQUEST_START, stream_id=12345, payload=b'{"ok":true}').encode()
print(json.dumps({
    "token": token,
    "pub": pub,
    "payload": payload,
    "sig": sig,
    "frame_hex": frame_bytes.hex(),
}))
`)

    // 1. TS derives the EXACT same public key from Python's token
    const tsPriv = deriveRelayPrivateKey(pyOut.token, 'cw_interop_01', 'auth')
    const tsPubText = relayPublicKeyText(tsPriv)
    expect(tsPubText).toBe(pyOut.pub)

    // 2. TS constructs the EXACT same challenge payload
    const tsPayload = relayChallengePayload(
      'server',
      'cw_interop_01',
      'conn-9',
      'nonce-xyz',
      7,
      1900000000,
    )
    expect(tsPayload).toBe(pyOut.payload)

    // 3. TS verifies Python's Ed25519 signature
    const loadedPub = loadRelayPublicKey(pyOut.pub)
    expect(verifyRelayText(loadedPub, tsPayload, pyOut.sig)).toBe(true)

    // 4. TS decodes Python's binary RelayFrame AND encodes byte-for-byte identically
    const pyFrameBuf = Buffer.from(pyOut.frame_hex, 'hex')
    const decoded = new RelayFrameDecoder().feed(pyFrameBuf)
    expect(decoded).toHaveLength(1)
    expect(decoded[0]?.kind).toBe(RelayFrameType.REQUEST_START)
    expect(decoded[0]?.streamId).toBe(12345)
    expect(decoded[0]?.payload.toString('utf8')).toBe('{"ok":true}')

    const tsEncoded = encodeRelayFrame({
      kind: RelayFrameType.REQUEST_START,
      streamId: 12345,
      payload: Buffer.from('{"ok":true}', 'utf8'),
    })
    expect(tsEncoded.equals(pyFrameBuf)).toBe(true)

    // 5. Python verifies TS's signature and decodes TS's frame
    const tsToken = generateRelayCommunicationToken()
    const tsKey2 = deriveRelayPrivateKey(tsToken, 'cw_interop_02', 'auth')
    const tsSig2 = signRelayText(tsKey2, 'hello-from-ts')
    const pyVerify = runPythonJson<{ verified: boolean; pub_match: boolean; stream_id: number }>(
      `
import json, os
from coworker.relay.crypto import private_key, public_key_text, verify_text
from coworker.relay.protocol import FrameDecoder

token = os.environ["TS_TOKEN"]
priv = private_key(token, "cw_interop_02", "auth")
pub = priv.public_key()
verify_text(pub, "hello-from-ts", os.environ["TS_SIG"])
frames = FrameDecoder().feed(bytes.fromhex(os.environ["TS_FRAME"]))
print(json.dumps({
    "verified": True,
    "pub_match": public_key_text(priv) == os.environ["TS_PUB"],
    "stream_id": frames[0].stream_id,
}))
`,
      {
        TS_TOKEN: tsToken,
        TS_PUB: relayPublicKeyText(tsKey2),
        TS_SIG: tsSig2,
        TS_FRAME: tsEncoded.toString('hex'),
      },
    )
    expect(pyVerify).toEqual({ verified: true, pub_match: true, stream_id: 12345 })
  })

  it('encrypts/decrypts Weixin AES-128-ECB CDN media identically to Python cryptography', () => {
    const keyHex = '00112233445566778899aabbccddeeff'
    const plaintext = '中文微信图片与Emoji🚀payload!'
    const tsCipher = encryptWeixinMedia(Buffer.from(plaintext, 'utf8'), Buffer.from(keyHex, 'hex'))

    const pyResult = runPythonJson<{ decrypted: string; cipher_match: boolean }>(
      `
import json, os
from coworker.channels.weixin.media import encrypt_aes_ecb, decrypt_aes_ecb

key = bytes.fromhex(os.environ["KEY_HEX"])
ts_cipher = bytes.fromhex(os.environ["TS_CIPHER"])
plain = decrypt_aes_ecb(ts_cipher, key).decode("utf-8")
py_cipher = encrypt_aes_ecb(plain.encode("utf-8"), key)
print(json.dumps({
    "decrypted": plain,
    "cipher_match": py_cipher == ts_cipher,
}))
`,
      { KEY_HEX: keyHex, TS_CIPHER: tsCipher.toString('hex') },
    )

    expect(pyResult.decrypted).toBe(plaintext)
    expect(pyResult.cipher_match).toBe(true)
    expect(decryptWeixinMedia(tsCipher, Buffer.from(keyHex, 'hex')).toString('utf8')).toBe(
      plaintext,
    )
  })

  it('builds identical CoWorker SystemPrompt sections (IDENTITY, INSTINCTS, GUIDELINES, LANGUAGE_POLICY) to Python', async () => {
    const fs = await import('node:fs')
    const os = await import('node:os')
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'coworker-prompt-parity-'))
    try {
      const idDir = path.join(tmp, 'identity')
      const id = new Identity(idDir)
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
      const tsSections = Object.fromEntries(
        builder.sectionPreviews().map((s) => [s.name, s.full_text]),
      )

      const pySections = runPythonJson<Record<string, string>>(
        `
import json, os
from coworker.identity.identity import Identity
from coworker.prompts.system_prompt import SystemPromptBuilder
from coworker.skills.loader import SkillLoader
from coworker.tools.registry import ToolRegistry

id_obj = Identity(os.environ["ID_DIR"])
id_obj.load()
b = SystemPromptBuilder(
    identity=id_obj,
    tool_registry=ToolRegistry(),
    skill_loader=SkillLoader(os.path.join(os.environ["TMP_DIR"], "skills")),
    thinking_path=os.path.join(os.environ["TMP_DIR"], "thinking.md"),
)
previews = {p["name"]: p["full_text"] for p in b.section_previews()}
print(json.dumps(previews, ensure_ascii=False))
`,
        { ID_DIR: idDir, TMP_DIR: tmp },
      )

      for (const section of ['IDENTITY', 'INSTINCTS', 'GUIDELINES', 'LANGUAGE_POLICY']) {
        expect(tsSections[section]).toBe(pySections[section])
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })
})
