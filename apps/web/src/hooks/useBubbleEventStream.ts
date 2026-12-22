import { useEffect, useRef, useState } from 'react';
import type { BubbleLifecycleEvent, BubbleScope } from '../api/types';
import {
  parseBubbleLifecycleEvent,
  parseBubbleSnapshot,
  splitSseBuffer,
  type BubbleRecord,
} from '../admin/bubbleEvents';
import { readAdminToken } from '../lib/adminToken';

const RECONNECT_DELAY_MS = 3000;

export type BubbleStreamStatus = 'connecting' | 'live' | 'reconnecting';

type BubbleEventStreamOptions = {
  scope: BubbleScope;
  bubbleId?: string;
  spriteId?: string;
  onSnapshot: (bubbles: BubbleRecord[]) => void;
  onEvent: (event: BubbleLifecycleEvent) => void;
  /** Called after a reconnect so the caller can reconcile finished records. */
  onReconnect?: () => void;
};

/**
 * Consumes `/api/admin/bubbles/events` with an authenticated fetch stream.
 * Native `EventSource` cannot attach the admin Bearer header, so this mirrors
 * the runtime-log reader and reconnects with a bounded delay after a drop.
 * The effect aborts the connection and reader whenever scope, bubble filter,
 * or the component itself goes away.
 */
export function useBubbleEventStream(options: BubbleEventStreamOptions): BubbleStreamStatus {
  const [status, setStatus] = useState<BubbleStreamStatus>('connecting');
  const handlers = useRef(options);
  handlers.current = options;
  const { scope, bubbleId, spriteId } = options;

  useEffect(() => {
    let disposed = false;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let controller: AbortController | null = null;
    let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    let connectedBefore = false;

    const scheduleReconnect = () => {
      if (disposed || retryTimer) return;
      setStatus('reconnecting');
      retryTimer = setTimeout(() => {
        retryTimer = null;
        void connect();
      }, RECONNECT_DELAY_MS);
    };

    const connect = async (): Promise<void> => {
      if (disposed) return;
      const abort = new AbortController();
      controller = abort;
      if (!connectedBefore) setStatus('connecting');
      try {
        const params = new URLSearchParams({ scope });
        if (bubbleId) params.set('bubble_id', bubbleId);
        if (spriteId) params.set('sprite', spriteId);
        const response = await fetch(`/api/admin/bubbles/events?${params.toString()}`, {
          headers: { Authorization: `Bearer ${readAdminToken()}` },
          signal: abort.signal,
        });
        if (disposed || abort.signal.aborted) return;
        if (!response.ok || !response.body) {
          scheduleReconnect();
          return;
        }
        setStatus('live');
        if (connectedBefore) handlers.current.onReconnect?.();
        connectedBefore = true;

        const streamReader = response.body.getReader();
        reader = streamReader;
        const decoder = new TextDecoder();
        let buffer = '';
        for (;;) {
          const { done, value } = await streamReader.read();
          if (done || disposed) break;
          buffer += decoder.decode(value, { stream: true });
          const { frames, rest } = splitSseBuffer(buffer);
          buffer = rest;
          for (const frame of frames) {
            if (frame.event === 'snapshot') {
              const bubbles = parseBubbleSnapshot(frame);
              if (bubbles) handlers.current.onSnapshot(bubbles);
            } else if (frame.event === 'bubble') {
              const event = parseBubbleLifecycleEvent(frame);
              if (event) handlers.current.onEvent(event);
            }
          }
        }
        if (!disposed) scheduleReconnect();
      } catch {
        if (!disposed && !abort.signal.aborted) scheduleReconnect();
      }
    };

    void connect();

    return () => {
      disposed = true;
      if (retryTimer) clearTimeout(retryTimer);
      if (reader) void reader.cancel().catch(() => {});
      controller?.abort();
    };
  }, [scope, bubbleId, spriteId]);

  return status;
}
