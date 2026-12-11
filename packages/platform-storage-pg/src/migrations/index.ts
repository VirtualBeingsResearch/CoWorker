import type { Migration } from '@coworker/platform-core'
import { identity } from './0001_identity.js'

/** Every migration this store brings, oldest first. The SQLite store brings the same numbers. */
export const MIGRATIONS: readonly Migration[] = [identity]
