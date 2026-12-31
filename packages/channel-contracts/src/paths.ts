/**
 * Node-side path helpers for channel plugins. Kept beside the contracts so a
 * plugin can build the same state-file layout without importing the runtime.
 */

import path from 'node:path'

/**
 * Directory that holds channel state files (poll offsets, contact maps,
 * pairing state). Python keeps them under `memory.db_path`, which is
 * `<dataDir>/memory` unless `MEMORY__DB_PATH` points somewhere else;
 * `stateDir` is that setting.
 */
export function channelStateDir(dataDir: string, stateDir?: string): string {
  const custom = stateDir?.trim()
  return custom ? path.join(custom) : path.join(dataDir, 'memory')
}
