/**
 * The chat the collaboration space's page asked the conversation panel to
 * show: read off its address, kept until the panel is up to show it, and
 * taken back once it was answered.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  answeredRoom,
  askedRoom,
  askForRoom,
  roomIn,
  roomOpener,
  subscribeToRoom,
} from '../src/client/roomRequest.js'

afterEach(() => {
  answeredRoom()
})

describe('the room a chat’s address names', () => {
  it('is the last of an address of a chat, and nothing else', () => {
    expect(roomIn('obj:im:spc_1:room_1')).toBe('room_1')
    expect(roomIn('obj:im:spc_1:general')).toBe('general')
    expect(roomIn(' obj:im:spc_1:room_1 ')).toBe('room_1')
    // Not a chat: a Space, a document, a piece of work, or a chat with a host named in it.
    for (const other of [
      'space:spc_1',
      'obj:doc:spc_1:doc_1',
      'obj:work:spc_1:w_1',
      'obj:im:spc_1:room_1@node_a',
      'obj:im:spc_1',
      'obj:im:spc_1:',
      '',
      'room:room_1',
    ])
      expect(roomIn(other), other).toBeUndefined()
  })
})

describe('asking the conversation panel for a chat', () => {
  it('asks for the room, and opens the panel that shows it', () => {
    const opened = vi.fn()
    const openRoom = roomOpener(opened)
    openRoom('obj:im:spc_1:room_9')
    expect(opened).toHaveBeenCalledTimes(1)
    expect(askedRoom()).toBe('room_9')
  })

  it('asks for nothing, and opens nothing, for an address that names no chat', () => {
    const opened = vi.fn()
    roomOpener(opened)('obj:doc:spc_1:doc_1')
    expect(opened).not.toHaveBeenCalled()
    expect(askedRoom()).toBeUndefined()
  })

  it('keeps the last asking, tells whoever waits, and is taken back once answered', () => {
    const told = vi.fn()
    const stop = subscribeToRoom(told)
    askForRoom('room_1')
    expect(askedRoom()).toBe('room_1')
    // Asked again before it is shown: the last asking stands.
    askForRoom('room_2')
    expect(askedRoom()).toBe('room_2')
    answeredRoom()
    expect(askedRoom()).toBeUndefined()
    expect(told).toHaveBeenCalledTimes(3)
    stop()
    askForRoom('room_3')
    expect(told).toHaveBeenCalledTimes(3)
  })
})
