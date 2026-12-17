import { useCallback, useEffect, useRef, useState } from 'react'
import type { HumanImMessage } from './api.js'
import { dmKey } from './conversations.js'
import { roomDmKey, type RoomDmMessage } from '@coworker/ui/im'
import {
  decodeLocalRead,
  encodeLocalRead,
  markConversationRead,
  markLocalRead,
  noteIncomingDm,
  pruneDmHistory,
} from './localRead.js'

export function useLocalRead(nodeId: string) {
  const storageKey = `coworker-im:local-read:v1:${nodeId}`
  const [state, setState] = useState(() => {
    try {
      return decodeLocalRead(window.localStorage.getItem(storageKey))
    } catch {
      return decodeLocalRead(null)
    }
  })
  const changed = useRef(false)
  useEffect(() => {
    if (!changed.current) return
    try {
      window.localStorage.setItem(storageKey, encodeLocalRead(state))
    } catch {
      // Retain this open panel's state if local storage is unavailable.
    }
  }, [state, storageKey])
  const receiveDms = useCallback((messages: readonly HumanImMessage[], historyKey?: string) => {
    changed.current = true
    setState((current) => {
      const next = messages.reduce((next, message) => {
        if (message.direction !== 'inbound' || message.status !== 'received') return next
        const key = historyKey ?? dmKey(message.peerNodeId, message.actorId)
        return noteIncomingDm(next, key, message)
      }, current)
      return historyKey ? pruneDmHistory(next, historyKey, messages) : next
    })
  }, [])
  const receiveRoomDmPreviews = useCallback((messages: readonly RoomDmMessage[]) => {
    changed.current = true
    setState((current) =>
      messages.reduce(
        (next, message) =>
          message.direction === 'inbound' && message.status === 'received'
            ? noteIncomingDm(next, roomDmKey(message), message)
            : next,
        current,
      ),
    )
  }, [])
  const readMessage = useCallback((key: string, id: string) => {
    changed.current = true
    setState((current) => markLocalRead(current, key, id))
  }, [])
  const readConversations = useCallback((entries: ReadonlyMap<string, readonly string[]>) => {
    changed.current = true
    setState((current) => {
      for (const [key, ids] of entries) current = markConversationRead(current, key, ids)
      return current
    })
  }, [])
  return { state, receiveDms, receiveRoomDmPreviews, readMessage, readConversations }
}
