import type { Migration } from '@coworker/platform-core'
import { identity } from './0001_identity.js'
import { kernel } from './0002_kernel.js'
import { workDrive } from './0003_work_drive.js'

/** Every migration this store brings, oldest first. The SQLite store brings the same numbers. */
export const MIGRATIONS: readonly Migration[] = [identity, kernel, workDrive]
