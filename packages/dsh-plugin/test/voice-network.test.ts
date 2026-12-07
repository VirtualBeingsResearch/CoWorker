import { expect, it } from 'vitest'
import { voiceIceServers } from '../src/host/voiceNetwork.js'

it('provides opt-in STUN and authenticated TURN configurations to the browser', () => {
  expect(voiceIceServers(undefined)).toEqual([])
  expect(
    voiceIceServers(
      JSON.stringify([
        { urls: 'stun:stun.example.test:3478' },
        {
          urls: ['turns:[2001:db8::1]:5349?transport=tcp'],
          username: 'fixture',
          credential: 'fixture-token',
        },
      ]),
    ),
  ).toEqual([
    { urls: ['stun:stun.example.test:3478'] },
    {
      urls: ['turns:[2001:db8::1]:5349?transport=tcp'],
      username: 'fixture',
      credential: 'fixture-token',
    },
  ])
})

it('rejects unsupported URLs and incomplete TURN credentials', () => {
  for (const fixture of [
    { urls: 'https://turn.example.test' },
    { urls: 'stun:stun.example.test:65536' },
    { urls: 'turn:user@turn.example.test', username: 'user', credential: 'fixture-token' },
    { urls: 'turn:turn.example.test' },
  ]) {
    expect(() => voiceIceServers(JSON.stringify([fixture]))).toThrow('invalid_ice_servers')
  }
})
