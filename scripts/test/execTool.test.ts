import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import {
  assertCmdSafeArgs,
  dshInvocation,
  findOnPath,
  isMainModule,
  isPnpmJsEntry,
  isSamePath,
  pnpmInvocation,
  quoteCmdArg,
  runDsh,
  runPnpm,
  runVitest,
  vitestInvocation,
  windowsCmdInvocation,
} from '../lib/execTool.mjs'

const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

function tempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), `coworker-exec-tool-${prefix}-`))
  tempDirs.push(dir)
  return dir
}

/** A tiny executable that prints its arguments, stored under a path with spaces. */
function fakeTool(name: string): string {
  const dir = path.join(tempDir('space'), 'dir with spaces')
  mkdirSync(dir, { recursive: true })
  const file = path.join(dir, name)
  if (process.platform === 'win32') {
    writeFileSync(
      file,
      ['@echo off', 'echo [%~1]', 'echo [%~2]', 'echo [%~3]', 'exit /b 0'].join('\r\n') + '\r\n',
      'utf8',
    )
  } else {
    writeFileSync(file, '#!/bin/sh\nprintf "[%s]\\n" "$1" "$2" "$3"\n', 'utf8')
    chmodSync(file, 0o755)
  }
  return file
}

describe('execTool', () => {
  it('quotes every argv for cmd.exe and wraps the whole line in quotes', () => {
    const invocation = windowsCmdInvocation(
      'C:\\Program Files\\DeepSeek Harness\\dsh.cmd',
      ['plugin', '--profile', 'dev'],
      { ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
    )

    expect(invocation.command).toBe('C:\\Windows\\System32\\cmd.exe')
    expect(invocation.args.slice(0, 3)).toEqual(['/d', '/s', '/c'])
    expect(invocation.args[3]).toBe(
      '""C:\\Program Files\\DeepSeek Harness\\dsh.cmd" "plugin" "--profile" "dev""',
    )
    expect(invocation.spawnOptions).toEqual({ windowsVerbatimArguments: true })
  })

  it('rejects cmd.exe metacharacters and control characters', () => {
    expect(() => assertCmdSafeArgs(['--profile', 'dev'])).not.toThrow()
    for (const unsafe of ['a&b', 'a|b', 'a>b', 'a<b', 'a^b', 'a%b', 'a!b', 'a"b', 'a\nb']) {
      expect(() => assertCmdSafeArgs(['ok', unsafe])).toThrow(/metacharacter/)
    }
    expect(() => windowsCmdInvocation('C:\\tools\\dsh.cmd', ['bad&arg'])).toThrow(/metacharacter/)
    expect(() => windowsCmdInvocation('C:\\bad&dir\\dsh.cmd', ['ok'])).toThrow(/metacharacter/)
  })

  it('rejects arguments ending in a backslash that would escape the closing quote', () => {
    expect(() => quoteCmdArg('C:\\dir\\')).toThrow(/backslash/)
    expect(() => assertCmdSafeArgs(['ok', 'C:\\dir\\'])).toThrow(/backslash/)
    expect(() => windowsCmdInvocation('C:\\tools\\dsh.cmd', ['--out', 'C:\\out\\'])).toThrow(
      /backslash/,
    )
    expect(() => quoteCmdArg('C:\\dir\\file.txt')).not.toThrow()
  })

  it('resolves a tool from a PATH entry that contains spaces', () => {
    const tool = fakeTool(process.platform === 'win32' ? 'fake-dsh.cmd' : 'fake-dsh')
    const env = {
      ...process.env,
      PATH: path.dirname(tool),
      Path: path.dirname(tool),
      PATHEXT: '.CMD;.EXE;.BAT',
    }

    const found = findOnPath('fake-dsh', env)
    expect(found?.toLowerCase()).toBe(tool.toLowerCase())
  })

  it('runs dsh from a path with spaces and captures stdout', async () => {
    const tool = fakeTool(process.platform === 'win32' ? 'dsh.cmd' : 'dsh')
    const result = await runDsh(['plugin', '--profile', 'dev'], {
      dshBin: tool,
      capture: true,
    })

    expect(result.code).toBe(0)
    expect(result.stdout).toContain('[plugin]')
    expect(result.stdout).toContain('[--profile]')
    expect(result.stdout).toContain('[dev]')
  })

  it('rejects cmd.exe metacharacters before launching a Windows batch tool', async () => {
    if (process.platform !== 'win32') return
    const tool = fakeTool('dsh.cmd')

    await expect(runDsh(['plugin', 'bad&arg'], { dshBin: tool, capture: true })).rejects.toThrow(
      /metacharacter/,
    )
  })

  it('prefers npm_execpath when pnpm runs the script', async () => {
    const dir = tempDir('npm-execpath')
    const fakePnpm = path.join(dir, 'pnpm.cjs')
    writeFileSync(
      fakePnpm,
      "process.stdout.write(`via-execpath:${process.argv.slice(2).join(',')}`)\n",
    )
    const env = { ...process.env, npm_execpath: fakePnpm }

    const result = await runPnpm(['--version', '--silent'], { env, capture: true })

    expect(result.code).toBe(0)
    expect(result.stdout).toBe('via-execpath:--version,--silent')
  })

  it('ignores an npm_execpath that is not a pnpm JavaScript entry', async () => {
    const dir = path.join(tempDir('npm-cli'), 'with space')
    mkdirSync(dir, { recursive: true })
    const npmCli = path.join(dir, 'npm-cli.js')
    writeFileSync(npmCli, "process.stdout.write('must-not-run')\n")
    const nativeDir = path.join(tempDir('native-pnpm'), 'with space')
    mkdirSync(nativeDir, { recursive: true })
    const nativePnpm = path.join(nativeDir, process.platform === 'win32' ? 'pnpm.exe' : 'pnpm')
    writeFileSync(nativePnpm, '')

    expect(isPnpmJsEntry(npmCli)).toBe(false)
    expect(isPnpmJsEntry(nativePnpm)).toBe(false)
    expect(isPnpmJsEntry(path.join(dir, 'pnpm.cjs'))).toBe(false)

    // With a non-pnpm npm_execpath (e.g. under `npm run`) the PATH pnpm is used.
    const fallback = path.join(dir, process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm')
    if (process.platform === 'win32') {
      writeFileSync(fallback, '@echo off\r\necho fallback-pnpm: %~1\r\n', 'utf8')
    } else {
      writeFileSync(fallback, '#!/bin/sh\necho fallback-pnpm: "$@"\n', 'utf8')
      chmodSync(fallback, 0o755)
    }
    const env: NodeJS.ProcessEnv = { ...process.env, PATH: dir, npm_execpath: npmCli }
    delete env.Path
    const invocation = pnpmInvocation(['--version'], { env })
    expect(invocation.command).not.toBe(process.execPath)

    const result = await runPnpm(['--version'], { env, capture: true })
    expect(result.code).toBe(0)
    expect(result.stdout).toContain('fallback-pnpm: --version')
  })

  it('falls back to pnpm on PATH when npm_execpath is absent', async () => {
    const dir = path.join(tempDir('fallback'), 'with space')
    mkdirSync(dir, { recursive: true })
    const fakePnpm = path.join(dir, process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm')
    if (process.platform === 'win32') {
      writeFileSync(fakePnpm, '@echo off\r\necho fallback-pnpm: %~1\r\n', 'utf8')
    } else {
      writeFileSync(fakePnpm, '#!/bin/sh\necho fallback-pnpm: "$@"\n', 'utf8')
      chmodSync(fakePnpm, 0o755)
    }
    const env: NodeJS.ProcessEnv = { ...process.env, PATH: dir, npm_execpath: undefined }
    delete env.Path
    delete env.npm_execpath

    const invocation = pnpmInvocation(['--version'], { env })
    expect([invocation.command, ...invocation.args].join(' ').toLowerCase()).toContain(
      fakePnpm.toLowerCase(),
    )

    const result = await runPnpm(['--version'], { env, capture: true })

    expect(result.code).toBe(0)
    expect(result.stdout).toContain('fallback-pnpm: --version')
    expect(existsSync(fakePnpm)).toBe(true)
  })

  it('launches vitest through its JavaScript entry instead of a .cmd shim', async () => {
    const invocation = vitestInvocation(['run'])

    expect(invocation.command).toBe(process.execPath)
    expect(existsSync(invocation.args[0]!)).toBe(true)
    expect(path.basename(invocation.args[0]!)).toContain('vitest')

    const result = await runVitest(['--version'], { capture: true })
    expect(result.code).toBe(0)
    expect(result.stdout).toMatch(/\d+\.\d+\.\d+/)
  })

  it('resolves an explicit dsh binary and rejects a missing one', () => {
    const tool = fakeTool(process.platform === 'win32' ? 'dsh.cmd' : 'dsh')
    expect(dshInvocation(['--version'], { dshBin: tool }).args.length).toBeGreaterThan(0)
    expect(() =>
      dshInvocation(['--version'], { dshBin: path.join(tempDir('missing'), 'dsh') }),
    ).toThrow(/not found/)
  })

  it('recognizes the entry module through case variants and links', () => {
    const dir = tempDir('entry')
    const entryDir = path.join(dir, 'real')
    mkdirSync(entryDir)
    const entry = path.join(entryDir, 'entry.mjs')
    writeFileSync(entry, '')
    const url = pathToFileURL(entry).href

    expect(isMainModule(url, ['node', entry])).toBe(true)
    expect(isMainModule(url, ['node', path.join(entryDir, 'other.mjs')])).toBe(false)
    expect(isMainModule(url, ['node'])).toBe(false)
    // Windows paths are case-insensitive; other platforms keep the case compare.
    expect(isMainModule(url, ['node', path.join(entryDir, 'ENTRY.MJS')], 'win32')).toBe(true)

    const linkDir = path.join(dir, 'linked')
    let linked = false
    try {
      symlinkSync(entryDir, linkDir, process.platform === 'win32' ? 'junction' : 'dir')
      linked = true
    } catch {
      // Creating links may be unavailable in a restricted environment.
    }
    if (linked) {
      expect(isMainModule(url, ['node', path.join(linkDir, 'entry.mjs')])).toBe(true)
      expect(isSamePath(linkDir, entryDir)).toBe(true)
    }
  })
})
