import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { parseArgs, passedCount } from '../acceptance-single-machine.js'

describe('single-machine acceptance runner', () => {
  it('locates the installed Vitest CLI through its package metadata', () => {
    const require = createRequire(import.meta.url)
    const packageFile = require.resolve('vitest/package.json')
    const { bin } = require(packageFile) as { bin: { vitest: string } }
    expect(existsSync(path.resolve(path.dirname(packageFile), bin.vitest))).toBe(true)
  })

  it('requires an explicit mode and both executable inputs for the standalone stage', () => {
    expect(parseArgs(['--software-only'])).toEqual({ kind: 'software' })
    expect(parseArgs(['--', '--software-only'])).toEqual({ kind: 'software' })
    expect(parseArgs(['--dsh-bundle', 'my bundle', '--dsh-node', 'node.exe'])).toEqual({
      kind: 'full',
      node: path.resolve('node.exe'),
      bundle: path.resolve('my bundle'),
    })
    expect(() => parseArgs([])).toThrow('Usage:')
    expect(() => parseArgs(['--dsh-node', 'node.exe'])).toThrow('Usage:')
    expect(() => parseArgs(['--software-only', '--dsh-node', 'node.exe'])).toThrow('Usage:')
    expect(() =>
      parseArgs(['--dsh-node', 'node.exe', '--dsh-node', 'other', '--dsh-bundle', 'bundle']),
    ).toThrow('Usage:')
  })

  const stage = { name: 'fixture', tests: ['packages/a/test/example.test.ts'] }
  const report = (status: string) => ({
    success: true,
    testResults: [
      {
        name: 'C:\\workspace\\packages\\a\\test\\example.test.ts',
        assertionResults: [
          { fullName: 'selected', status },
          { fullName: 'other', status: 'pending' },
        ],
      },
    ],
  })
  it('requires the targeted case to pass even if Vitest reports success', () => {
    const selected = { ...stage, nameFilter: '^selected$' }
    expect(passedCount(report('passed'), selected)).toBe(1)
    expect(() => passedCount(report('pending'), selected)).toThrow('did not all run and pass')
    expect(() => passedCount(report('passed'), { ...stage, nameFilter: '^missing$' })).toThrow(
      'did not all run and pass',
    )
    expect(() => passedCount(report('passed'), stage)).toThrow('did not all run and pass')
    expect(() => passedCount({ success: false }, selected)).toThrow('did not report success')
  })
})
