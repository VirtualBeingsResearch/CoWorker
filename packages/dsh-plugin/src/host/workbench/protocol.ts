import { randomUUID } from 'node:crypto'
import { WORKBENCH_PROTOCOL_VERSION } from '../../../../channels/src/workbenchProtocol.js'
import { record, WorkbenchError } from './contracts.js'

const REGISTER = '/api/communicate/register'
const ACTOR = 'dsh:workbench'
const MAX_FRAME = 256 * 1024
const CALL_TIMEOUT = 5_000

async function consumeFrames(body: ReadableStream<Uint8Array>, receive: (frame: unknown) => void) {
  const reader = body.getReader()
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let buffer = ''
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return
      buffer += decoder.decode(value, { stream: true })
      for (;;) {
        const boundary = /\r?\n\r?\n/.exec(buffer)
        if (!boundary) break
        if (boundary.index > MAX_FRAME) throw new Error('frame_too_large')
        const text = buffer.slice(0, boundary.index)
        buffer = buffer.slice(boundary.index + boundary[0].length)
        const data = text
          .split(/\r?\n/)
          .filter((line) => line.startsWith('data:'))
          .map((line) => line.slice(5).replace(/^ /, ''))
          .join('\n')
        if (data) {
          let frame: unknown
          try {
            frame = JSON.parse(data) as unknown
          } catch {
            continue
          }
          if (record(frame) && frame.type === 'connection.rejected') return
          receive(frame)
        }
      }
      if (buffer.length > MAX_FRAME) throw new Error('frame_too_large')
    }
  } finally {
    await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
}

export class LocalWorkbenchProtocol {
  private readonly lifetime = new AbortController()
  private registrationId?: string
  private participantId?: string
  private opening?: Promise<void>
  private reading?: Promise<void>
  private closing?: Promise<void>
  private connected = false

  constructor(
    private readonly origin: string,
    private readonly communicationToken: string,
  ) {
    // Callers can only supply the address validated by the managed child's IPC readiness check.
    if (!/^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(origin)) throw new WorkbenchError('invalid_request')
  }

  get active() {
    return this.connected
  }

  open(receive: (frame: unknown) => void, disconnected: () => void, signal: AbortSignal) {
    this.opening ??= this.connect(receive, disconnected, signal)
    return this.opening
  }

  private async connect(
    receive: (frame: unknown) => void,
    disconnected: () => void,
    signal: AbortSignal,
  ) {
    const connectSignal = AbortSignal.any([
      this.lifetime.signal,
      signal,
      AbortSignal.timeout(CALL_TIMEOUT),
    ])
    const registration = await this.request(REGISTER, 'POST', connectSignal, {
      kind: 'coworker-dsh',
      client_id: `desk-dsh:${ACTOR}`,
      display_name: 'DSH Workbench',
      metadata: {
        protocol_versions: [WORKBENCH_PROTOCOL_VERSION],
        desktop_id: 'desk-dsh',
        actor_id: ACTOR,
      },
    })
    if (registration.status === 303 && registration.headers.get('location') === '/admin') {
      await registration.body?.cancel()
      throw new WorkbenchError('setup_required')
    }
    const value = await readRegistration(registration)
    this.registrationId = value.registration_id
    this.participantId = value.participant_id
    const session = new AbortController()
    const cancelHandshake = () => session.abort()
    connectSignal.throwIfAborted()
    connectSignal.addEventListener('abort', cancelHandshake, { once: true })
    let response: Response
    try {
      response = await this.request(
        `/sse/${encodeURIComponent(this.participantId)}`,
        'GET',
        AbortSignal.any([session.signal, this.lifetime.signal]),
        undefined,
        'text/event-stream',
      )
    } finally {
      connectSignal.removeEventListener('abort', cancelHandshake)
    }
    if (
      !response.ok ||
      response.headers.has('x-connection-rejected') ||
      !response.body ||
      !response.headers.get('content-type')?.startsWith('text/event-stream')
    ) {
      await response.body?.cancel()
      throw new WorkbenchError('command_bridge_unavailable')
    }
    if (connectSignal.aborted) {
      await response.body?.cancel().catch(() => undefined)
      connectSignal.throwIfAborted()
    }
    this.connected = true
    this.reading = consumeFrames(response.body, receive)
      .catch(() => undefined)
      .finally(() => {
        this.connected = false
        this.lifetime.abort()
        disconnected()
      })
  }

  async emit(
    type:
      'desktop.command.result' | 'desktop.approval.requested' | 'desktop.server_request.resolved',
    requestId: string,
    payload: Record<string, unknown>,
  ) {
    if (!this.active || !this.participantId) return
    const response = await this.request(
      '/messages',
      'POST',
      AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(CALL_TIMEOUT)]),
      {
        type,
        sender_id: this.participantId,
        message_id: randomUUID(),
        protocol_version: WORKBENCH_PROTOCOL_VERSION,
        request_id: requestId,
        payload,
      },
    )
    await response.body?.cancel()
    if (!response.ok) throw new Error('reply_rejected')
  }

  close(): Promise<void> {
    this.lifetime.abort()
    this.closing ??= (async () => {
      await this.opening?.catch(() => undefined)
      await this.reading
      if (!this.registrationId) return
      for (const delay of [0, 100, 400]) {
        if (delay) await new Promise<void>((resolve) => setTimeout(resolve, delay))
        const response = await this.request(
          `${REGISTER}/${encodeURIComponent(this.registrationId)}`,
          'DELETE',
          AbortSignal.timeout(1_000),
        ).catch(() => undefined)
        await response?.body?.cancel().catch(() => undefined)
        if (response?.status !== 409) return
      }
    })()
    return this.closing
  }

  private request(
    path: string,
    method: string,
    signal: AbortSignal,
    body?: unknown,
    accept = 'application/json',
  ) {
    return fetch(new URL(path, this.origin), {
      method,
      signal,
      redirect: 'manual',
      headers: {
        authorization: `Bearer ${this.communicationToken}`,
        accept,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })
  }
}

async function readRegistration(response: Response) {
  if (!response.ok || !response.body) {
    await response.body?.cancel()
    throw new WorkbenchError('command_bridge_unavailable')
  }
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > 8192) throw new WorkbenchError('command_bridge_unavailable')
      chunks.push(value)
    }
  } finally {
    await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
  const value: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  if (
    !record(value) ||
    value.negotiated_protocol_version !== WORKBENCH_PROTOCOL_VERSION ||
    typeof value.registration_id !== 'string' ||
    !/^[a-f0-9]{32}$/.test(value.registration_id) ||
    typeof value.participant_id !== 'string' ||
    !/^coworker-dsh:[a-zA-Z0-9_:-]{1,128}$/.test(value.participant_id)
  ) {
    throw new WorkbenchError('command_bridge_unavailable')
  }
  return { registration_id: value.registration_id, participant_id: value.participant_id }
}
