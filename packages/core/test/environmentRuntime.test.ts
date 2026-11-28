import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  Identity,
  SystemPromptBuilder,
  collectEnvSnapshot,
  diffEnvSnapshot,
  loadAndUpdateEnvSnapshot,
  tr,
} from '../src/index.js'

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.()
  }
})

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), `coworker-environment-${prefix}-`))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

const runtimeLabel = (key: string) => tr(key)

describe('environment snapshot', () => {
  it('is stored under the key names Python uses', () => {
    const dir = makeTempDir('keys')
    const file = path.join(dir, 'env_snapshot.json')

    const result = loadAndUpdateEnvSnapshot(file, { runtimeLocale: 'zh-CN', cwd: dir })

    const stored = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
    expect(stored['python_version']).toBe(process.version)
    expect(stored['python_executable']).toBe(process.execPath)
    expect(stored).not.toHaveProperty('runtime_version')
    expect(stored).not.toHaveProperty('runtime_executable')
    expect(result.current.python_version).toBe(process.version)
    expect(result.envDiff).toBeNull()
  })

  it('reports the runtime change an upgrade from Python is', () => {
    const current = collectEnvSnapshot({ runtimeLocale: 'zh-CN' })

    const diff = diffEnvSnapshot(
      { ...current, python_version: '3.13.7', python_executable: '/usr/bin/python3' },
      current,
    )

    expect(diff).toContain(
      tr('startup.env_item', {
        label: runtimeLabel('startup.env_runtime_version'),
        old: '3.13.7',
        new: process.version,
      }),
    )
    expect(diff).toContain(
      tr('startup.env_item', {
        label: runtimeLabel('startup.env_runtime_executable'),
        old: '/usr/bin/python3',
        new: process.execPath,
      }),
    )
    // The agent is told about a runtime, not about Python.
    expect(diff).not.toContain(tr('startup.env_python_version'))
    expect(diff).not.toContain(tr('startup.env_python_executable'))
  })

  it('still compares snapshots written by earlier TypeScript versions', () => {
    const current = collectEnvSnapshot({ runtimeLocale: 'zh-CN' })
    const legacy: Record<string, unknown> = {
      ...current,
      runtime_version: 'v20.0.0',
      runtime_executable: '/old/bin/node',
    }
    delete legacy['python_version']
    delete legacy['python_executable']

    const diff = diffEnvSnapshot(legacy, current)

    expect(diff).toContain('v20.0.0')
    expect(diff).toContain(process.version)
    expect(diff).toContain('/old/bin/node')

    // Nothing changed: nothing is reported.
    const same: Record<string, unknown> = {
      ...current,
      runtime_version: current.python_version,
      runtime_executable: current.python_executable,
    }
    delete same['python_version']
    delete same['python_executable']
    expect(diffEnvSnapshot(same, current)).toBeNull()
  })

  it('tells the agent about a changed environment on a restart', () => {
    const dir = makeTempDir('startup')
    const file = path.join(dir, 'env_snapshot.json')
    writeFileSync(
      file,
      JSON.stringify({
        python_version: '3.13.7',
        os: 'LegacyOS 1.0',
        cwd: '/previous/workspace',
        runtime_locale: 'en',
      }),
      'utf8',
    )

    const result = loadAndUpdateEnvSnapshot(file, { runtimeLocale: 'zh-CN', cwd: dir })

    expect(result.envDiff).toContain('LegacyOS 1.0')
    expect(result.envDiff).toContain(process.version)
    expect(result.localeDiff).toBe(tr('startup.locale_changed', { old: 'en', new: 'zh-CN' }))
    expect(result.environmentFragment).toBe(
      tr('startup.environment_fragment', { changes: result.envDiff }) +
        tr('startup.environment_fragment', { changes: result.localeDiff }),
    )
  })
})

describe('environment section of the system prompt', () => {
  function buildPrompt(options: { gitCommit?: string | null } = {}): string {
    const dir = makeTempDir('prompt')
    const identity = new Identity(path.join(dir, 'identity'))
    identity.load()
    return new SystemPromptBuilder({
      identity,
      thinkingPath: path.join(dir, 'thinking.md'),
      ...(options.gitCommit !== undefined ? { gitCommit: options.gitCommit } : {}),
    }).build()
  }

  it('names the Node.js version and executable as the runtime, not as Python', () => {
    const prompt = buildPrompt()

    expect(prompt).toContain(
      tr('prompt.environment.runtime_version', { value: `Node ${process.versions.node}` }),
    )
    expect(prompt).toContain(
      tr('prompt.environment.runtime_executable', { value: process.execPath }),
    )
    expect(prompt).not.toContain(tr('prompt.environment.python_version', { value: '' }).trim())
    expect(prompt).not.toContain(tr('prompt.environment.python_executable', { value: '' }).trim())
  })

  it('shows the code revision only when it is known', () => {
    const line = tr('prompt.environment.git_commit', { value: '' }).trim()

    expect(buildPrompt({ gitCommit: '201b4c4' })).toContain(
      tr('prompt.environment.git_commit', { value: '201b4c4' }),
    )
    expect(buildPrompt()).not.toContain(line)
    expect(buildPrompt({ gitCommit: null })).not.toContain(line)
  })
})
