import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { tr } from '@coworker/i18n'

const IDENTITY_FILES = {
  name: 'name.txt',
  personality: 'personality.md',
  current_location: 'current_location.txt',
} as const

export type IdentityField = keyof typeof IDENTITY_FILES

/**
 * Python-compatible Identity store (`identity/name.txt`, `personality.md`,
 * `current_location.txt`).
 */
export class Identity {
  readonly dir: string
  name = ''
  personality = ''
  currentLocation = ''

  constructor(identityDir: string) {
    this.dir = path.resolve(identityDir)
  }

  get isInitialized(): boolean {
    return existsSync(path.join(this.dir, IDENTITY_FILES.name))
  }

  load(): void {
    mkdirSync(this.dir, { recursive: true })
    const read = (file: string): string => {
      const full = path.join(this.dir, file)
      return existsSync(full) ? readFileSync(full, 'utf8').trim() : ''
    }
    this.name = read(IDENTITY_FILES.name)
    this.personality = read(IDENTITY_FILES.personality)
    this.currentLocation = read(IDENTITY_FILES.current_location)
  }

  update(values: Partial<Record<IdentityField, string>>): void {
    mkdirSync(this.dir, { recursive: true })
    for (const [key, val] of Object.entries(values) as Array<[IdentityField, string | undefined]>) {
      if (val === undefined) continue
      writeFileSync(path.join(this.dir, IDENTITY_FILES[key]), val.trim(), 'utf8')
    }
    this.load()
  }

  toSystemPromptSection(): string {
    if (!this.isInitialized) {
      return tr('identity.uninitialized')
    }
    const parts = [tr('identity.name', { name: this.name })]
    if (this.currentLocation) {
      parts.push(tr('identity.location', { location: this.currentLocation }))
    }
    if (this.personality) {
      parts.push(this.personality)
    }
    return parts.join('\n\n')
  }
}
