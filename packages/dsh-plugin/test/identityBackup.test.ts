import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createImNodeIdentity, importEncryptedIdentity } from '@virtualbeings/im-proto/wire'
import { afterEach, beforeAll, expect, it } from 'vitest'
import { IdentityBackup } from '../src/host/identityBackup.js'
import { type HumanCredentials } from '../src/host/im/identity.js'
import { HumanImStore } from '../src/host/im/store.js'

type Record = Awaited<ReturnType<HumanCredentials['modifyRecord']>>
const key = 'coworker-im/human-test'
const passphrase = '  Isolated identity backup test 🗝️  '
const directories: string[] = []

async function testDatabase() {
  const folder = await mkdtemp(join(tmpdir(), 'dsh-identity-backup-'))
  directories.push(folder)
  return join(folder, 'messages.sqlite')
}

function makeBackup(databasePath: string, initial?: Record) {
  let record = initial
  let beforeWrite: (() => void) | undefined
  const backup = new IdentityBackup({
    credentials: {
      async readRecord() {
        return record
      },
      async modifyRecord(_key, mutate) {
        beforeWrite?.()
        record = (await mutate(record)) ?? record
        return record
      },
    },
    credentialKey: key,
    databasePath,
  })
  return {
    backup,
    read: () => record,
    createConcurrentRecord(value: Record) {
      beforeWrite = () => {
        record = value
      }
    },
  }
}

function bind(databasePath: string, nodeId?: string) {
  const store = new HumanImStore(databasePath)
  try {
    if (nodeId !== undefined) {
      store.bindIdentity(nodeId)
      store.retainPort(48000)
    }
  } finally {
    store.close()
  }
}

let identity: Awaited<ReturnType<typeof createImNodeIdentity>>
let otherIdentity: typeof identity
let bundle: string

beforeAll(async () => {
  identity = await createImNodeIdentity({ actors: ['default'] })
  otherIdentity = await createImNodeIdentity({ actors: ['default'] })
  const databasePath = await testDatabase()
  bind(databasePath, identity.node_id)
  const source = makeBackup(databasePath, { kind: 'grant', payload: identity })
  ;({ bundle } = await source.backup.export(passphrase))
})

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((folder) => rm(folder, { recursive: true, force: true })),
  )
})

it('exports a protocol-compatible encrypted identity without exposing plaintext keys', async () => {
  expect(bundle.startsWith('im-id:v1:')).toBe(true)
  expect(bundle.includes(identity.private_key)).toBe(false)
  expect(bundle.includes(identity.enc_private_key)).toBe(false)
  expect(bundle.includes(passphrase)).toBe(false)
  await expect(importEncryptedIdentity(bundle, passphrase)).resolves.toMatchObject(identity)
})

it('requires an explicit bounded passphrase and never provisions a missing identity during export', async () => {
  const databasePath = await testDatabase()
  const { backup, read } = makeBackup(databasePath)
  await expect(backup.export('   ')).rejects.toMatchObject({ code: 'identity_passphrase_invalid' })
  await expect(backup.restore(bundle, undefined)).rejects.toMatchObject({
    code: 'identity_passphrase_invalid',
  })
  await expect(backup.restore(bundle, '🗝'.repeat(1024))).rejects.toMatchObject({
    code: 'identity_passphrase_invalid',
  })
  await expect(backup.export(passphrase)).rejects.toMatchObject({ code: 'human_identity_missing' })
  expect(read()).toBeUndefined()
  await expect(stat(databasePath)).rejects.toMatchObject({ code: 'ENOENT' })
})

it('restores the existing node keys and keeps its database binding and port', async () => {
  const databasePath = await testDatabase()
  bind(databasePath, identity.node_id)
  const { backup, read } = makeBackup(databasePath)
  await expect(backup.restore(bundle, passphrase)).resolves.toEqual({ nodeId: identity.node_id })
  expect(read()).toMatchObject({ kind: 'grant', payload: identity })
  const store = new HumanImStore(databasePath)
  try {
    expect(store.settings()).toMatchObject({ node_id: identity.node_id, port: 48000 })
  } finally {
    store.close()
  }
})

it('accepts an absent or initialized empty database without creating an identity row', async () => {
  const missingPath = await testDatabase()
  const blankPath = await testDatabase()
  bind(blankPath)
  for (const path of [missingPath, blankPath]) {
    const { backup, read } = makeBackup(path)
    await expect(backup.restore(bundle, passphrase)).resolves.toEqual({ nodeId: identity.node_id })
    expect(read()).toMatchObject({ kind: 'grant', payload: identity })
  }
  await expect(stat(missingPath)).rejects.toMatchObject({ code: 'ENOENT' })
  const store = new HumanImStore(blankPath)
  try {
    expect(store.settings()).toBeUndefined()
  } finally {
    store.close()
  }
})

it('refuses to replace existing credentials even when a record appeared during decryption', async () => {
  const databasePath = await testDatabase()
  const existing = { kind: 'api-key', key: 'fixture-record' } as const
  const occupied = makeBackup(databasePath, existing)
  await expect(occupied.backup.restore(bundle, passphrase)).rejects.toMatchObject({
    code: 'human_identity_exists',
  })
  expect(occupied.read()).toBe(existing)

  const racing = makeBackup(databasePath)
  racing.createConcurrentRecord(existing)
  await expect(racing.backup.restore(bundle, passphrase)).rejects.toMatchObject({
    code: 'human_identity_exists',
  })
  expect(racing.read()).toBe(existing)
})

it('rejects a mismatched bound node and an unbound database with existing state', async () => {
  const databasePath = await testDatabase()
  bind(databasePath, otherIdentity.node_id)
  const target = makeBackup(databasePath)
  await expect(target.backup.restore(bundle, passphrase)).rejects.toMatchObject({
    code: 'human_identity_mismatch',
  })
  expect(target.read()).toBeUndefined()
  const source = makeBackup(databasePath, { kind: 'grant', payload: identity })
  await expect(source.backup.export(passphrase)).rejects.toMatchObject({
    code: 'human_identity_mismatch',
  })

  const unboundPath = await testDatabase()
  bind(unboundPath)
  const db = new DatabaseSync(unboundPath)
  try {
    db.prepare('INSERT INTO human_peers (node_id, value) VALUES (?, ?)').run(
      otherIdentity.node_id,
      '{}',
    )
  } finally {
    db.close()
  }
  const unbound = makeBackup(unboundPath)
  await expect(unbound.backup.restore(bundle, passphrase)).rejects.toMatchObject({
    code: 'human_identity_mismatch',
  })
  expect(unbound.read()).toBeUndefined()
})

it('rejects wrong passphrases and invalid bundles without including the inputs in the error', async () => {
  const { backup, read } = makeBackup(await testDatabase())
  // Spaces are part of the passphrase and must be passed through unchanged.
  await expect(backup.restore(bundle, passphrase.trim())).rejects.toThrow(
    /^identity_backup_invalid$/,
  )
  await expect(backup.restore('im-id:v1:fixture-bundle', passphrase)).rejects.toThrow(
    /^identity_backup_invalid$/,
  )
  await expect(backup.restore(`im-id:v1:${'a'.repeat(16 * 1024)}`, passphrase)).rejects.toThrow(
    /^identity_backup_invalid$/,
  )
  expect(read()).toBeUndefined()
})
