/**
 * Where the node has always kept its Spaces, and what becomes of that file
 * when the platform moves the node's state to PostgreSQL.
 *
 * This is apart from the rest of the platform host because the server asks it
 * with the platform off too: a start that would quietly begin with nothing is
 * stopped here, before anything is opened.
 */
import { existsSync } from 'node:fs'
import { readdir, rename } from 'node:fs/promises'
import path from 'node:path'
import { SqliteStorage } from '@virtualbeings/im-proto/storage-sqlite'
import type { PlatformStore } from '@coworker/platform-core'

/** Why the platform cannot start: everything wrong with what it was told, said at once. */
export class PlatformHostError extends Error {
  constructor(readonly problems: readonly string[]) {
    super(`The platform cannot start:\n${problems.map((problem) => `  - ${problem}`).join('\n')}`)
    this.name = 'PlatformHostError'
  }
}

/** The file the node has always kept its Spaces in. */
export const imStateFile = (dataDir: string): string => path.join(dataDir, 'im', 'im.sqlite')

/** What the file above is named once its contents were carried to PostgreSQL. */
const CARRIED = 'im.sqlite.before-postgres'

/**
 * Moves the node's state to the store it is given, once: when the file the
 * node kept it in is there, and the store has none of its own. The file is
 * not deleted — it is named for where its contents went, and is not read
 * again, so that going back to a file is a decision made on purpose, and not
 * a start that quietly reads what is out of date.
 */
export async function carryImState(
  store: Pick<PlatformStore, 'kv'>,
  dataDir: string,
): Promise<'nothing' | 'carried'> {
  const file = imStateFile(dataDir)
  if (!existsSync(file)) return 'nothing'
  const before = new SqliteStorage(file)
  let entries
  try {
    entries = await before.entries()
  } finally {
    await before.close?.()
  }
  if (entries.length === 0) return 'nothing'
  if ((await store.kv.entries()).length > 0) return 'nothing'
  for (const entry of entries) await store.kv.set(entry.key, entry.value, entry.expiresAt)
  let name = CARRIED
  for (let at = 2; existsSync(path.join(path.dirname(file), name)); at += 1)
    name = `${CARRIED}-${at}`
  await rename(file, path.join(path.dirname(file), name))
  return 'carried'
}

/**
 * Whether the node's state was carried to PostgreSQL and nothing was brought
 * back: a start on a file would begin with nothing, and say nothing of it.
 */
export async function stateCarriedAway(dataDir: string): Promise<boolean> {
  const dir = path.dirname(imStateFile(dataDir))
  if (existsSync(imStateFile(dataDir))) return false
  if (!existsSync(dir)) return false
  const names = await readdir(dir)
  return names.some((name) => name === CARRIED || name.startsWith(`${CARRIED}-`))
}
