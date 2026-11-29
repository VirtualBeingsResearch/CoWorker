import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  Identity,
  SystemPromptBuilder,
  collectEnvSnapshot,
  describeRunningBuild,
  diffEnvSnapshot,
  loadAndUpdateEnvSnapshot,
  tr,
  type RunningBuildDescription,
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

  it('stores the running code version beside the workspace version', () => {
    const dir = makeTempDir('build')
    const file = path.join(dir, 'env_snapshot.json')

    const result = loadAndUpdateEnvSnapshot(file, {
      runtimeLocale: 'zh-CN',
      cwd: dir,
      build: { commit: 'abc1234', stale: true },
    })

    expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({ build_commit: 'abc1234' })
    expect(result.runningBuild).toEqual({ runningVersion: 'abc1234', status: 'stale' })
  })

  it('leaves the running code version out when it cannot be named', () => {
    const dir = makeTempDir('build-unknown')
    const file = path.join(dir, 'env_snapshot.json')

    const result = loadAndUpdateEnvSnapshot(file, {
      runtimeLocale: 'zh-CN',
      cwd: dir,
      buildUnknown: true,
    })

    expect(JSON.parse(readFileSync(file, 'utf8'))).not.toHaveProperty('build_commit')
    expect(result.runningBuild).toEqual({ runningVersion: null, status: 'unknown' })
  })

  it('names the workspace and the running code version apart in a restart notice', () => {
    const current = collectEnvSnapshot({ runtimeLocale: 'zh-CN' })
    const before: Record<string, unknown> = {
      ...current,
      git_commit: 'aaa1111',
      build_commit: 'aaa1111',
    }
    const after = { ...current, git_commit: 'bbb2222', build_commit: 'bbb2222' }

    const diff = diffEnvSnapshot(before, after)

    expect(diff).toContain(
      tr('startup.env_item', {
        label: tr('startup.env_git_commit'),
        old: 'aaa1111',
        new: 'bbb2222',
      }),
    )
    expect(diff).toContain(
      tr('startup.env_item', {
        label: tr('startup.env_build_commit'),
        old: 'aaa1111',
        new: 'bbb2222',
      }),
    )
  })

  it('reports only the workspace change when code was pulled without a rebuild', () => {
    const current = collectEnvSnapshot({ runtimeLocale: 'zh-CN' })
    const before: Record<string, unknown> = {
      ...current,
      git_commit: 'aaa1111',
      build_commit: 'aaa1111',
    }
    // Still the previous build: only HEAD moved.
    const after = { ...current, git_commit: 'bbb2222', build_commit: 'aaa1111' }

    const diff = diffEnvSnapshot(before, after)

    expect(diff).toContain(
      tr('startup.env_item', {
        label: tr('startup.env_git_commit'),
        old: 'aaa1111',
        new: 'bbb2222',
      }),
    )
    expect(diff).not.toContain(tr('startup.env_build_commit'))
  })
})

describe.skipIf(spawnSync('git', ['--version']).status !== 0)(
  'running build in a Git checkout',
  () => {
    it('lets an unversioned build that matches the sources carry the workspace version', () => {
      const dir = makeTempDir('build-git')
      const git = (...args: string[]) => spawnSync('git', args, { cwd: dir, encoding: 'utf8' })
      git('init', '--initial-branch=main')
      git('config', 'user.name', 'Environment Test')
      git('config', 'user.email', 'environment@example.com')
      writeFileSync(path.join(dir, 'app.txt'), 'app\n', 'utf8')
      expect(git('add', '-A').status).toBe(0)
      expect(git('commit', '-m', 'initial').status).toBe(0)

      // A Docker image builds without `.git`, so its stamp names no commit.
      const fresh = collectEnvSnapshot({ cwd: dir, build: { commit: null, stale: false } })
      expect(fresh.build_commit).toBe(fresh.git_commit)

      const stale = collectEnvSnapshot({ cwd: dir, build: { commit: null, stale: true } })
      expect(stale).not.toHaveProperty('build_commit')
    })
  },
)

describe('running build', () => {
  it('separates what runs from what the workspace is at', () => {
    expect(describeRunningBuild({ head: 'aaa1111' })).toEqual({
      runningVersion: null,
      status: 'source',
    })
    expect(describeRunningBuild({ head: 'aaa1111', buildUnknown: true })).toEqual({
      runningVersion: null,
      status: 'unknown',
    })
    expect(
      describeRunningBuild({ head: 'aaa1111', build: { commit: 'aaa1111', stale: false } }),
    ).toEqual({
      runningVersion: 'aaa1111',
      status: 'fresh',
    })
    // Built from exactly the current sources, which is what their version then names.
    expect(
      describeRunningBuild({ head: 'aaa1111', build: { commit: null, stale: false } }),
    ).toEqual({
      runningVersion: 'aaa1111',
      status: 'fresh',
    })
    expect(describeRunningBuild({ head: null, build: { commit: null, stale: false } })).toEqual({
      runningVersion: null,
      status: 'fresh',
    })
    expect(
      describeRunningBuild({ head: 'bbb2222', build: { commit: 'aaa1111', stale: true } }),
    ).toEqual({
      runningVersion: 'aaa1111',
      status: 'stale',
    })
    expect(describeRunningBuild({ head: 'bbb2222', build: { commit: null, stale: true } })).toEqual(
      {
        runningVersion: null,
        status: 'stale_unversioned',
      },
    )
  })
})

describe('environment section of the system prompt', () => {
  function buildPrompt(
    options: { gitCommit?: string | null; build?: RunningBuildDescription | null } = {},
  ): string {
    const dir = makeTempDir('prompt')
    const identity = new Identity(path.join(dir, 'identity'))
    identity.load()
    return new SystemPromptBuilder({
      identity,
      thinkingPath: path.join(dir, 'thinking.md'),
      ...(options.gitCommit !== undefined ? { gitCommit: options.gitCommit } : {}),
      ...(options.build !== undefined ? { build: options.build } : {}),
    }).build()
  }

  const runningLine = (value: string) => tr('prompt.environment.build_commit', { value })
  const workspaceLine = (value: string) => tr('prompt.environment.git_commit', { value })
  const BUILD_STATUS_LINES = [
    'prompt.environment.build_stale',
    'prompt.environment.build_stale_unversioned',
    'prompt.environment.build_unknown',
  ] as const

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

  it('shows the workspace code version only when it is known', () => {
    const line = tr('prompt.environment.git_commit', { value: '' }).trim()

    expect(buildPrompt({ gitCommit: '201b4c4' })).toContain(
      tr('prompt.environment.git_commit', { value: '201b4c4' }),
    )
    expect(buildPrompt()).not.toContain(line)
    expect(buildPrompt({ gitCommit: null })).not.toContain(line)
  })

  it('adds nothing about a build when the sources are what runs', () => {
    const prompt = buildPrompt({ gitCommit: 'aaa1111' })

    expect(prompt).not.toContain(runningLine(''))
    for (const key of BUILD_STATUS_LINES) {
      expect(prompt).not.toContain(tr(key))
    }
  })

  it('names the workspace and the running code version apart', () => {
    const prompt = buildPrompt({
      gitCommit: 'aaa1111',
      build: { runningVersion: 'aaa1111', status: 'fresh' },
    })

    expect(prompt).toContain(runningLine('aaa1111'))
    expect(prompt).toContain(workspaceLine('aaa1111'))
    for (const key of BUILD_STATUS_LINES) {
      expect(prompt).not.toContain(tr(key))
    }
  })

  it('shows both versions and explains a build the workspace moved past', () => {
    const prompt = buildPrompt({
      gitCommit: 'bbb2222',
      build: { runningVersion: 'aaa1111', status: 'stale' },
    })

    expect(prompt).toContain(runningLine('aaa1111'))
    expect(prompt).toContain(workspaceLine('bbb2222'))
    expect(prompt).toContain(tr('prompt.environment.build_stale'))
    expect(prompt).not.toContain(tr('prompt.environment.build_stale_unversioned'))
    expect(prompt).not.toContain(tr('prompt.environment.build_unknown'))
  })

  it('says so when a build the workspace moved past has no recorded version', () => {
    const prompt = buildPrompt({
      gitCommit: 'bbb2222',
      build: { runningVersion: null, status: 'stale_unversioned' },
    })

    expect(prompt).not.toContain(runningLine(''))
    expect(prompt).toContain(workspaceLine('bbb2222'))
    expect(prompt).toContain(tr('prompt.environment.build_stale_unversioned'))
    expect(prompt).not.toContain(tr('prompt.environment.build_stale'))
  })

  it('says so when compiled output carries no stamp', () => {
    const prompt = buildPrompt({
      gitCommit: 'bbb2222',
      build: { runningVersion: null, status: 'unknown' },
    })

    expect(prompt).not.toContain(runningLine(''))
    expect(prompt).toContain(workspaceLine('bbb2222'))
    expect(prompt).toContain(tr('prompt.environment.build_unknown'))
    expect(prompt).not.toContain(tr('prompt.environment.build_stale'))
  })
})
