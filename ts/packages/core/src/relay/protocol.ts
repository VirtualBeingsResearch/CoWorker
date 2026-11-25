/**
 * Binary framing byte-for-byte compatible with Python `relay/protocol.py`
 * and Rust Desktop bridge (`!BBII` big-endian header).
 */
export const RELAY_PROTOCOL_VERSION = 1
export const RELAY_MAX_INNER_FRAME = 1024 * 1024
const HEADER_SIZE = 10

export enum RelayFrameType {
  CLIENT_PROOF_CHALLENGE = 1,
  CLIENT_PROOF = 2,
  CLIENT_READY = 3,
  REQUEST_START = 10,
  REQUEST_BODY = 11,
  REQUEST_END = 12,
  REQUEST_CANCEL = 13,
  RESPONSE_START = 20,
  RESPONSE_BODY = 21,
  RESPONSE_END = 22,
  RESPONSE_ERROR = 23,
  PING = 30,
  PONG = 31,
}

const VALID_FRAME_TYPES = new Set<number>(
  Object.values(RelayFrameType).filter((v): v is number => typeof v === 'number'),
)

export interface RelayFrame {
  kind: RelayFrameType
  streamId: number
  payload: Buffer
}

export function encodeRelayFrame(frame: RelayFrame): Buffer {
  if (frame.payload.byteLength > RELAY_MAX_INNER_FRAME) {
    throw new Error('Inner Relay frame is too large')
  }
  const header = Buffer.allocUnsafe(HEADER_SIZE)
  header.writeUInt8(RELAY_PROTOCOL_VERSION, 0)
  header.writeUInt8(frame.kind, 1)
  header.writeUInt32BE(frame.streamId >>> 0, 2)
  header.writeUInt32BE(frame.payload.byteLength >>> 0, 6)
  return Buffer.concat([header, frame.payload])
}

export class RelayFrameDecoder {
  private buffer: Buffer = Buffer.alloc(0)

  feed(chunk: Uint8Array): RelayFrame[] {
    this.buffer = Buffer.concat([this.buffer, Buffer.from(chunk)])
    const frames: RelayFrame[] = []
    while (this.buffer.byteLength >= HEADER_SIZE) {
      const version = this.buffer.readUInt8(0)
      const rawKind = this.buffer.readUInt8(1)
      const streamId = this.buffer.readUInt32BE(2)
      const length = this.buffer.readUInt32BE(6)
      if (version !== RELAY_PROTOCOL_VERSION || length > RELAY_MAX_INNER_FRAME) {
        throw new Error('Invalid inner Relay frame header')
      }
      const total = HEADER_SIZE + length
      if (this.buffer.byteLength < total) break
      if (!VALID_FRAME_TYPES.has(rawKind)) {
        throw new Error(`Unknown inner Relay frame type: ${rawKind}`)
      }
      const payload = Buffer.from(this.buffer.subarray(HEADER_SIZE, total))
      this.buffer = Buffer.from(this.buffer.subarray(total))
      frames.push({ kind: rawKind as RelayFrameType, streamId, payload })
    }
    return frames
  }
}
