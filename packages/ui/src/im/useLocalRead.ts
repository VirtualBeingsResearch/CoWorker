import { useCallback, useState } from 'react'
import type { HumanImMessage } from './rooms/types.js'
import { dmKey } from './model.js'
import { roomDmKey, type RoomDmMessage } from './rooms/roomDm.js'
import {
  decodeLocalRead,
  encodeLocalRead,
  forgetLocalRead,
  markConversationRead,
  markLocalRead,
  noteIncomingDm,
  pruneDmHistory,
} from './localRead.js'

export function useLocalRead(nodeId: string, storage: Storage | undefined) {
  const storageKey = `coworker-im:local-read:v1:${nodeId}`
  const [state, setState] = useState(() => {
    try {
      return decodeLocalRead(storage?.getItem(storageKey) ?? null)
    } catch {
      return decodeLocalRead(null)
    }
  })
  const update = useCallback(
    (
      change: (current: ReturnType<typeof decodeLocalRead>) => ReturnType<typeof decodeLocalRead>,
    ) => {
      setState((current) => {
        const next = change(current)
        try {
          storage?.setItem(storageKey, encodeLocalRead(next))
        } catch {
          // Retain this open panel's state if local storage is unavailable.
        }
        return next
      })
    },
    [storage, storageKey],
  )
  const receiveDms = useCallback(
    (messages: readonly HumanImMessage[], historyKey?: string) => {
      update((current) => {
        const next = messages.reduce((next, message) => {
          if (message.direction !== 'inbound' || message.status !== 'received') return next
          const key = historyKey ?? dmKey(message.peerNodeId, message.actorId)
          return noteIncomingDm(next, key, message)
        }, current)
        return historyKey ? pruneDmHistory(next, historyKey, messages) : next
      })
    },
    [update],
  )
  const receiveRoomDmPreviews = useCallback(
    (messages: readonly RoomDmMessage[]) => {
      update((current) =>
        messages.reduce(
          (next, message) =>
            message.direction === 'inbound' && message.status === 'received'
              ? noteIncomingDm(next, roomDmKey(message), message)
              : next,
          current,
        ),
      )
    },
    [update],
  )
  const readMessage = useCallback(
    (key: string, id: string) => {
      update((current) => markLocalRead(current, key, id))
    },
    [update],
  )
  const readConversations = useCallback(
    (entries: ReadonlyMap<string, readonly string[]>) => {
      update((current) => {
        for (const [key, ids] of entries) current = markConversationRead(current, key, ids)
        return current
      })
    },
    [update],
  )
  const forgetConversation = useCallback(
    (key: string) => {
      update((current) => forgetLocalRead(current, key))
    },
    [update],
  )
  return {
    state,
    receiveDms,
    receiveRoomDmPreviews,
    readMessage,
    readConversations,
    forgetConversation,
  }
}
