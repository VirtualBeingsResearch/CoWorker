import { mkdir, open, readFile, rename, rm } from 'node:fs/promises'
import path from 'node:path'
import {
  createImNodeIdentity,
  validatePrivateIdentity,
  type ImNodeIdentity,
  type NodeCapabilities,
} from '@virtualbeings/im-proto/wire'

export async function loadOrCreateIdentity(
  dataDir: string,
  options: { capabilities?: NodeCapabilities; endpoints?: string[]; actors?: string[] } = {},
): Promise<ImNodeIdentity> {
  const dir = path.join(dataDir, 'im', 'identity')
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const file = path.join(dir, 'im-identity.json')
  try {
    return await validatePrivateIdentity(JSON.parse(await readFile(file, 'utf8')))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
      throw new Error('Stored IM identity is invalid; refusing to replace it', { cause: error })
  }
  const identity = await createImNodeIdentity({
    capabilities: options.capabilities ?? { participant: true, relay: true, host: true },
    endpoints: options.endpoints,
    actors: options.actors ?? ['main'],
  })
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`
  const handle = await open(temp, 'wx', 0o600)
  try {
    await handle.writeFile(JSON.stringify(identity))
    await handle.sync()
  } finally {
    await handle.close()
  }
  try {
    await rename(temp, file)
  } catch (error) {
    await rm(temp, { force: true })
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    return validatePrivateIdentity(JSON.parse(await readFile(file, 'utf8')))
  }
  return identity
}
export async function persistIdentity(dataDir: string, identity: ImNodeIdentity): Promise<void> {
  const validated = await validatePrivateIdentity(identity)
  const file = path.join(dataDir, 'im', 'identity', 'im-identity.json')
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`
  const handle = await open(temp, 'wx', 0o600)
  try {
    await handle.writeFile(JSON.stringify(validated))
    await handle.sync()
  } finally {
    await handle.close()
  }
  await rename(temp, file)
}
