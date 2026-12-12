import { existsSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { expect, it } from 'vitest'
import { HumanImRuntime, type HumanCredentials } from '../src/host/im/runtime.js'
import type { CallSnapshot, VoiceCall } from '../src/client/voice/call.js'
import type { VoicePresenceInput, VoiceSignalInput } from '../src/client/voice/protocol.js'

const { chromium } = createRequire(new URL('../../core/package.json', import.meta.url))(
  'playwright',
)
const acceptance = process.env['COWORKER_SINGLE_MACHINE_REQUIRED'] === '1'
const hasChromium = existsSync(chromium.executablePath())
if (!hasChromium && acceptance) {
  throw new Error('Chromium is required; run pnpm run browser:install chromium')
}

// A deterministic 440 Hz PCM microphone source for Chromium. Audio still
// traverses the normal capture, WebRTC encoding, transport and decoding paths.
function microphoneTone(): Buffer {
  const rate = 48_000
  const bytes = Buffer.alloc(44 + 2 * rate)
  bytes.write('RIFF', 0)
  bytes.writeUInt32LE(bytes.length - 8, 4)
  bytes.write('WAVEfmt ', 8)
  bytes.writeUInt32LE(16, 16)
  bytes.writeUInt16LE(1, 20)
  bytes.writeUInt16LE(1, 22)
  bytes.writeUInt32LE(rate, 24)
  bytes.writeUInt32LE(2 * rate, 28)
  bytes.writeUInt16LE(2, 32)
  bytes.writeUInt16LE(16, 34)
  bytes.write('data', 36)
  bytes.writeUInt32LE(2 * rate, 40)
  for (let i = 0; i < rate; i++) {
    bytes.writeInt16LE(Math.round(12_000 * Math.sin((2 * Math.PI * 440 * i) / rate)), 44 + 2 * i)
  }
  return bytes
}

const room = 'single-machine-media'
type VoiceRequest =
  | { kind: 'presence'; input: VoicePresenceInput }
  | { kind: 'signal'; input: VoiceSignalInput }
  | { kind: 'poll'; cursor: number }

// Expose only the three methods used by the production VoiceCall. Every
// signaling request goes through a real node, not an in-browser message bus.
function voiceRpc(node: HumanImRuntime, hostNodeId: string, request: VoiceRequest) {
  if (request.kind === 'presence') return node.setVoicePresence(room, hostNodeId, request.input)
  if (request.kind === 'signal') return node.sendVoiceSignal(room, hostNodeId, request.input)
  return node.pollRoomVoice(room, hostNodeId, request.cursor)
}

interface MediaTestWindow extends Window {
  VoiceHarness: { VoiceCall: typeof VoiceCall }
  voiceRpc(
    request: Extract<VoiceRequest, { kind: 'presence' }>,
  ): ReturnType<HumanImRuntime['setVoicePresence']>
  voiceRpc(
    request: Extract<VoiceRequest, { kind: 'signal' }>,
  ): ReturnType<HumanImRuntime['sendVoiceSignal']>
  voiceRpc(
    request: Extract<VoiceRequest, { kind: 'poll' }>,
  ): Promise<ReturnType<HumanImRuntime['pollRoomVoice']>>
  call: VoiceCall
  snapshot?: CallSnapshot
  dropped?: string
  captureCount: number
  captures: MediaStreamTrack[]
  meters: Partial<Record<'camera' | 'screen', HTMLVideoElement>>
  audio?: HTMLAudioElement
  connections: RTCPeerConnection[]
}

it.skipIf(!acceptance)(
  'receives real WebRTC audio, camera and a marked share on two loopback nodes',
  async () => {
    const folder = await mkdtemp(path.join(tmpdir(), 'cw-voice-loopback-'))
    const runtimes: HumanImRuntime[] = []
    const wav = path.join(folder, 'mic.wav')
    const browser = await writeFile(wav, microphoneTone())
      .then(() =>
        chromium.launch({
          args: [
            '--use-fake-device-for-media-stream',
            '--use-fake-ui-for-media-stream',
            `--use-file-for-fake-audio-capture=${wav}`,
            '--autoplay-policy=no-user-gesture-required',
          ],
        }),
      )
      .catch(async (error: unknown) => {
        await rm(folder, { recursive: true, force: true })
        throw error
      })
    try {
      async function node(label: string) {
        let stored: Awaited<ReturnType<HumanCredentials['modifyRecord']>>
        const runtime = await HumanImRuntime.start({
          databasePath: path.join(folder, `${label}.sqlite`),
          credentialKey: label,
          credentials: {
            async modifyRecord(_key, mutate) {
              stored = (await mutate(stored)) ?? stored
              return stored
            },
          },
          retryIntervalMs: 100,
        })
        runtimes.push(runtime)
        return runtime
      }
      const left = await node('left')
      const right = await node('right')
      const hostNodeId = left.identity().nodeId
      await left.addPairing(right.identity().pairingCode)
      await right.addPairing(left.identity().pairingCode)
      await left.createRoom({ room_id: room, kind: 'voice', name: 'Media acceptance' })
      expect(
        await left.issueRoomInvite({
          room_id: room,
          host_node_id: hostNodeId,
          target_node_id: right.identity().nodeId,
          target_actor: 'default',
        }),
      ).toMatchObject({ status: 'accepted' })
      await expect.poll(() => right.listRoomInvites().length).toBe(1)
      expect(
        await right.respondRoomInvite(right.listRoomInvites()[0]!.ticket.invite_id, 'accept'),
      ).toMatchObject({ status: 'joined' })

      const script = (
        await build({
          entryPoints: [fileURLToPath(new URL('../src/client/voice/call.ts', import.meta.url))],
          format: 'iife',
          globalName: 'VoiceHarness',
          bundle: true,
          write: false,
        })
      ).outputFiles[0]!.text
      const errors: string[] = []
      const pages = await Promise.all(
        [left, right].map(async (runtime) => {
          const context = await browser.newContext()
          const page = await context.newPage()
          page.on('pageerror', (error: Error) => errors.push(error.message))
          await page.route(
            'http://localhost/voice-acceptance',
            (route: { fulfill(options: { contentType: string; body: string }): Promise<void> }) =>
              route.fulfill({
                contentType: 'text/html',
                body: '<!doctype html><title>Voice fixture</title>',
              }),
          )
          await page.exposeFunction('voiceRpc', (request: VoiceRequest) =>
            voiceRpc(runtime, hostNodeId, request),
          )
          await page.goto('http://localhost/voice-acceptance')
          await page.addScriptTag({ content: script })
          await page.evaluate(
            ({
              room,
              hostNodeId,
              nodeId,
            }: {
              room: string
              hostNodeId: string
              nodeId: string
            }) => {
              const w = window as unknown as MediaTestWindow
              w.connections = []
              const Peer = RTCPeerConnection
              window.RTCPeerConnection = class extends Peer {
                constructor(configuration?: RTCConfiguration) {
                  super(configuration)
                  w.connections.push(this)
                }
              }
              w.captureCount = 0
              w.captures = []
              w.meters = {}
              const getUserMedia = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices)
              navigator.mediaDevices.getUserMedia = async (input) => {
                w.captureCount++
                const stream = await getUserMedia(input)
                w.captures.push(...stream.getTracks())
                return stream
              }
              // Deterministic share source. The application and receiver still use
              // the real screen transceiver; no native screen picker is exercised.
              navigator.mediaDevices.getDisplayMedia = async () => {
                w.captureCount++
                const canvas = document.createElement('canvas')
                canvas.width = 80
                canvas.height = 60
                const ctx = canvas.getContext('2d')!
                ctx.fillStyle = '#d03050'
                ctx.fillRect(0, 0, 80, 60)
                const stream = canvas.captureStream(10)
                const [track] = stream.getVideoTracks()
                w.captures.push(track!)
                const redraw = () => {
                  if (track?.readyState !== 'live') return
                  ctx.fillRect(0, 0, 80, 60)
                  setTimeout(redraw, 80)
                }
                redraw()
                return stream
              }
              w.call = new w.VoiceHarness.VoiceCall(
                room,
                hostNodeId,
                { actorId: 'default', nodeId },
                true,
                {
                  setVoicePresence: (_room, _host, input) =>
                    w.voiceRpc({ kind: 'presence', input }),
                  sendVoiceSignal: (_room, _host, input) => w.voiceRpc({ kind: 'signal', input }),
                  pollRoomVoice: (_room, _host, cursor) => w.voiceRpc({ kind: 'poll', cursor }),
                },
                [],
                (snapshot) => {
                  w.snapshot = snapshot
                },
                (error) => {
                  w.dropped = error
                },
              )
              w.call.start()
            },
            { room, hostNodeId, nodeId: runtime.identity().nodeId },
          )
          return page
        }),
      )
      const [sender, receiver] = pages
      const callState = () => {
        const w = window as unknown as MediaTestWindow
        return {
          joined: w.snapshot?.joining === false,
          peer: w.snapshot?.peers[0]?.state,
          captures: w.captureCount,
          dropped: w.dropped ?? null,
        }
      }
      const bothConnected = () => Promise.all(pages.map((page) => page.evaluate(callState)))
      await expect
        .poll(bothConnected, { timeout: 20_000 })
        .toEqual(Array(2).fill({ joined: true, peer: 'connected', captures: 0, dropped: null }))
      await sender.evaluate(async () => {
        const w = window as unknown as MediaTestWindow
        await w.call.toggle('microphone')
        await w.call.toggle('camera')
        await w.call.toggle('screen')
      })
      await receiver.evaluate(() => {
        const w = window as unknown as MediaTestWindow
        for (const kind of ['camera', 'screen'] as const) {
          const element = document.createElement('video')
          element.autoplay = element.muted = element.playsInline = true
          document.body.append(element)
          w.meters[kind] = element
        }
      })
      await expect
        .poll(
          () =>
            receiver.evaluate(async () => {
              const w = window as unknown as MediaTestWindow
              const streams = w.snapshot?.peers[0]?.streams
              if (!streams?.camera || !streams.screen || !streams.microphone) return null
              if (!w.audio) {
                const audio = document.createElement('audio')
                audio.srcObject = streams.microphone
                document.body.append(audio)
                w.audio = audio
                await audio.play()
              }
              const videos = { camera: streams.camera, screen: streams.screen }
              for (const kind of ['camera', 'screen'] as const) {
                const video = w.meters[kind]!
                if (video.srcObject !== videos[kind]) video.srcObject = videos[kind]
              }
              const camera = w.meters.camera!
              const screen = w.meters.screen!
              if (camera.readyState < 2 || screen.readyState < 2) return null
              const pixel = document.createElement('canvas').getContext('2d')!
              pixel.drawImage(screen, 0, 0, 1, 1)
              const [red, green, blue] = pixel.getImageData(0, 0, 1, 1).data
              const stats = await w.connections[0]!.getStats()
              let heard = false
              stats.forEach((report) => {
                if (report.type === 'inbound-rtp' && report.kind === 'audio') {
                  heard ||= report.packetsReceived > 0 && report.totalAudioEnergy > 0.001
                }
              })
              return {
                audio: heard,
                camera: camera.videoWidth > 0,
                share: red! > 160 && green! < 95 && blue! > 45 && blue! < 130,
              }
            }),
          { timeout: 15_000 },
        )
        .toEqual({ audio: true, camera: true, share: true })

      const end = () => {
        const w = window as unknown as MediaTestWindow
        w.call.close()
        return w.captures.map((track) => track.readyState)
      }
      expect(await sender.evaluate(end)).toEqual(['ended', 'ended', 'ended'])
      await expect
        .poll(
          () =>
            receiver.evaluate(() => (window as unknown as MediaTestWindow).snapshot?.peers.length),
          { timeout: 5_000 },
        )
        .toBe(0)
      await receiver.evaluate(end)
      expect(errors).toEqual([])
    } finally {
      try {
        await browser.close()
      } finally {
        await Promise.allSettled(runtimes.reverse().map((runtime) => runtime.close()))
        await rm(folder, { recursive: true, force: true })
      }
    }
  },
  55_000,
)
