import WebSocket from 'ws'
import type { WeComWebSocketLike } from './wecom/wecomManager.js'

/** Adapts the `ws` socket to the manager's injectable socket surface. */
export function createWebSocketAdapter(url: string): WeComWebSocketLike {
  const socket = new WebSocket(url)
  return {
    get readyState() {
      return socket.readyState
    },
    send(data) {
      socket.send(data)
    },
    close(code, reason) {
      socket.close(code, reason)
    },
    // `never` keeps the handler assignable to every overload of the interface.
    addEventListener(type: 'open' | 'message' | 'close' | 'error', listener: (evt: never) => void) {
      const emit = listener as (evt: unknown) => void
      if (type === 'open') {
        socket.on('open', () => emit(undefined))
      } else if (type === 'message') {
        socket.on('message', (data: WebSocket.RawData) =>
          emit({ data: Buffer.isBuffer(data) ? data.toString('utf8') : String(data) }),
        )
      } else if (type === 'close') {
        socket.on('close', (code: number, reason: Buffer) =>
          emit({
            code,
            reason: Buffer.isBuffer(reason) ? reason.toString('utf8') : String(reason ?? ''),
          }),
        )
      } else if (type === 'error') {
        socket.on('error', (err: Error) => emit(err))
      }
    },
  }
}
