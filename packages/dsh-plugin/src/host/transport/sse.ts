import type { SseEvent } from './types.js'

export interface SseParser {
  push(chunk: Uint8Array): SseEvent[]
  flush(): SseEvent[]
}

/**
 * Incremental Server-Sent Events parser.
 *
 * Accepts arbitrary UTF-8 chunk boundaries, ignores comments, joins multiple
 * `data:` lines with newlines, and emits a trailing frame on `flush()` even when
 * the stream closes without a final blank line.
 */
export function createSseParser(): SseParser {
  const decoder = new TextDecoder()
  let buffer = ''
  let event = ''
  let data: string[] = []
  let id: string | undefined
  let retry: number | undefined

  const dispatch = (): SseEvent | null => {
    if (data.length === 0 && event === '' && id === undefined) {
      retry = undefined
      return null
    }
    const frame: SseEvent = {
      event: event || 'message',
      data: data.join('\n'),
      ...(id !== undefined ? { id } : {}),
      ...(retry !== undefined ? { retry } : {}),
    }
    event = ''
    data = []
    retry = undefined
    return frame
  }

  const consumeLine = (rawLine: string): SseEvent | null => {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
    if (line === '') return dispatch()
    if (line.startsWith(':')) return null
    const colon = line.indexOf(':')
    const field = colon < 0 ? line : line.slice(0, colon)
    let value = colon < 0 ? '' : line.slice(colon + 1)
    if (value.startsWith(' ')) value = value.slice(1)
    switch (field) {
      case 'event':
        event = value
        break
      case 'data':
        data.push(value)
        break
      case 'id':
        if (!value.includes('\0')) id = value
        break
      case 'retry':
        if (/^\d+$/.test(value)) retry = Number(value)
        break
      default:
        break
    }
    return null
  }

  return {
    push(chunk: Uint8Array): SseEvent[] {
      const frames: SseEvent[] = []
      buffer += decoder.decode(chunk, { stream: true })
      let index = buffer.indexOf('\n')
      while (index >= 0) {
        const line = buffer.slice(0, index)
        buffer = buffer.slice(index + 1)
        const frame = consumeLine(line)
        if (frame) frames.push(frame)
        index = buffer.indexOf('\n')
      }
      return frames
    },
    flush(): SseEvent[] {
      const frames: SseEvent[] = []
      buffer += decoder.decode()
      if (buffer.length > 0) {
        const frame = consumeLine(buffer)
        if (frame) frames.push(frame)
        buffer = ''
      }
      const tail = dispatch()
      if (tail) frames.push(tail)
      return frames
    },
  }
}

/** Convenience async generator over an arbitrary byte stream. */
export async function* readSseStream(stream: AsyncIterable<Uint8Array>): AsyncGenerator<SseEvent> {
  const parser = createSseParser()
  for await (const chunk of stream) {
    for (const event of parser.push(chunk)) yield event
  }
  for (const event of parser.flush()) yield event
}
