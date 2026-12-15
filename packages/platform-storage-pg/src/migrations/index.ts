import type { Migration } from '@coworker/platform-core'
import { identity } from './0001_identity.js'
import { kernel } from './0002_kernel.js'
import { workDrive } from './0003_work_drive.js'
import { mvpAuth } from './0004_mvp_auth.js'
import { docSchema } from './0005_doc_schema.js'

/** Every migration this store brings, oldest first. The SQLite store brings the same numbers. */
export const MIGRATIONS: readonly Migration[] = [identity, kernel, workDrive, mvpAuth, docSchema]
