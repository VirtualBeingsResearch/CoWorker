import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { afterEach, describe, expect, it } from 'vitest'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')

const tmpDirs: string[] = []
afterEach(() => {
  while (tmpDirs.length > 0) {
    rmSync(tmpDirs.pop()!, { recursive: true, force: true })
  }
})

/**
 * The two ways the compiled CLI is started by default: the command of the
 * container image and `pnpm start`. Each is `node`, its options, then the
 * entry point.
 */
function startCommands(): Record<'image' | 'pnpmStart', string[]> {
  const dockerfile = readFileSync(path.join(ROOT, 'Dockerfile'), 'utf8').replaceAll('\r\n', '\n')
  const image = JSON.parse(/^CMD (\[.*\])$/m.exec(dockerfile)?.[1] ?? '[]') as string[]
  const { scripts } = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as {
    scripts: Record<string, string>
  }
  return { image, pnpmStart: (scripts['start'] ?? '').split(/\s+/) }
}

describe('Default start commands', () => {
  it.each([
    ['the image CMD', 'image'],
    ['pnpm start', 'pnpmStart'],
  ] as const)('%s starts the compiled CLI with source maps', (_name, command) => {
    const argv = startCommands()[command]
    expect(argv[0]).toBe('node')
    expect(argv.slice(1, -1)).toEqual(['--enable-source-maps'])
    expect(argv.at(-1)).toMatch(/packages\/server\/dist\/cli\.js$/)
  })

  it('reports an uncaught error at its TypeScript line', () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'coworker-start-command-'))
    tmpDirs.push(tmp)
    // What the build leaves beside one line of TypeScript.
    const source = "throw new Error('boom')\n"
    const { outputText, sourceMapText } = ts.transpileModule(source, {
      fileName: 'thrower.ts',
      compilerOptions: { sourceMap: true, target: ts.ScriptTarget.ES2022 },
    })
    writeFileSync(path.join(tmp, 'thrower.ts'), source)
    writeFileSync(path.join(tmp, 'thrower.js'), outputText)
    writeFileSync(path.join(tmp, 'thrower.js.map'), sourceMapText!)

    const script = path.join(tmp, 'thrower.js')
    const crash = (options: string[]) =>
      spawnSync(process.execPath, [...options, script], { encoding: 'utf8' }).stderr

    expect(crash([])).toMatch(/thrower\.js:\d+:\d+/)
    for (const argv of Object.values(startCommands())) {
      expect(crash(argv.slice(1, -1))).toMatch(/thrower\.ts:\d+:\d+/)
    }
  })
})
