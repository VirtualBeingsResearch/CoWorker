import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { resolvePython } from '../src/index.js'

const dirs: string[] = []

/** An empty project with a fake interpreter at each of the given relative paths. */
function project(...interpreters: string[]): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'coworker-python-'))
  dirs.push(dir)
  for (const interpreter of interpreters) {
    mkdirSync(path.dirname(path.join(dir, interpreter)), { recursive: true })
    writeFileSync(path.join(dir, interpreter), '')
  }
  return dir
}

/** What an empty environment resolves to once no setting and no project venv applies. */
function fallback(platform: 'win32' | 'linux'): string {
  // The container image's venv comes ahead of the PATH name wherever it exists.
  return existsSync('/opt/venv/bin/python')
    ? '/opt/venv/bin/python'
    : platform === 'win32'
      ? 'python'
      : 'python3'
}

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe('resolvePython', () => {
  it('ranks the caller choice, COWORKER_PYTHON and virtual environments in that order', () => {
    const dir = project('.venv/Scripts/python.exe', '.venv/bin/python')
    const env = { COWORKER_PYTHON: '/shared/python' }
    expect(resolvePython({ explicit: '/chosen/python', env, cwd: dir, platform: 'linux' })).toBe(
      '/chosen/python',
    )
    expect(resolvePython({ env, cwd: dir, platform: 'linux' })).toBe('/shared/python')
  })

  it('ignores blank settings and trims the others', () => {
    const dir = project('.venv/bin/python')
    const blank = { COWORKER_PYTHON: ' ' }
    expect(resolvePython({ explicit: '  ', env: blank, cwd: dir, platform: 'linux' })).toBe(
      path.join(dir, '.venv', 'bin', 'python'),
    )
    expect(resolvePython({ env: { COWORKER_PYTHON: ' /shared/python ' } })).toBe('/shared/python')
    expect(resolvePython({ explicit: ' /chosen/python ' })).toBe('/chosen/python')
  })

  it('uses the venv layout of the platform under the project root', () => {
    const windows = project('.venv/Scripts/python.exe')
    expect(resolvePython({ env: {}, cwd: windows, platform: 'win32' })).toBe(
      path.join(windows, '.venv', 'Scripts', 'python.exe'),
    )
    // The other platforms do not see the Windows layout, nor the other way round.
    expect(resolvePython({ env: {}, cwd: windows, platform: 'linux' })).toBe(fallback('linux'))

    const unix = project('.venv/bin/python')
    const unixPython = path.join(unix, '.venv', 'bin', 'python')
    expect(resolvePython({ env: {}, cwd: unix, platform: 'linux' })).toBe(unixPython)
    expect(resolvePython({ env: {}, cwd: unix, platform: 'darwin' })).toBe(unixPython)
    expect(resolvePython({ env: {}, cwd: unix, platform: 'win32' })).toBe(fallback('win32'))
  })

  it('finds the project venv above the working directory, not only in it', () => {
    const root = project('pyproject.toml', '.venv/bin/python')
    mkdirSync(path.join(root, 'packages', 'core'), { recursive: true })
    const nested = path.join(root, 'packages', 'core')
    expect(resolvePython({ env: {}, cwd: nested, platform: 'linux' })).toBe(
      path.join(root, '.venv', 'bin', 'python'),
    )

    const windows = project('pyproject.toml', '.venv/Scripts/python.exe')
    mkdirSync(path.join(windows, 'packages', 'core'), { recursive: true })
    expect(
      resolvePython({ env: {}, cwd: path.join(windows, 'packages', 'core'), platform: 'win32' }),
    ).toBe(path.join(windows, '.venv', 'Scripts', 'python.exe'))
  })

  it('does not adopt a virtual environment that is not a project root', () => {
    // A `.venv` in a plain parent directory is some other tool's environment;
    // only the working directory itself and marked project roots count.
    const parent = project('.venv/bin/python')
    const child = path.join(parent, 'elsewhere')
    mkdirSync(child, { recursive: true })
    expect(resolvePython({ env: {}, cwd: child, platform: 'linux' })).toBe(fallback('linux'))
  })

  it('uses COWORKER_WORKSPACE_PATH when the process runs outside the checkout', () => {
    const checkout = project('.venv/bin/python')
    const elsewhere = project()
    const env = { COWORKER_WORKSPACE_PATH: checkout }
    expect(resolvePython({ env, cwd: elsewhere, platform: 'linux' })).toBe(
      path.join(checkout, '.venv', 'bin', 'python'),
    )
  })

  it('falls back to the PATH name when nothing else names an interpreter', () => {
    const dir = project()
    expect(resolvePython({ env: {}, cwd: dir, platform: 'linux' })).toBe(fallback('linux'))
    expect(resolvePython({ env: {}, cwd: dir, platform: 'win32' })).toBe(fallback('win32'))
  })

  it('reads COWORKER_PYTHON from the process environment by default', () => {
    const previous = process.env['COWORKER_PYTHON']
    process.env['COWORKER_PYTHON'] = '/shared/python'
    try {
      expect(resolvePython()).toBe('/shared/python')
    } finally {
      if (previous === undefined) delete process.env['COWORKER_PYTHON']
      else process.env['COWORKER_PYTHON'] = previous
    }
  })
})
