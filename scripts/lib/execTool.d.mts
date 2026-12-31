export interface RunOptions {
  cwd?: string
  env?: NodeJS.ProcessEnv
  capture?: boolean
}

export interface DshRunOptions extends RunOptions {
  dshBin?: string
}

export interface RunResult {
  code: number
  signal: NodeJS.Signals | null
  stdout: string
  stderr: string
}

export interface Invocation {
  command: string
  args: string[]
  spawnOptions: { windowsVerbatimArguments?: boolean }
}

export const repoRoot: string
export const CMD_UNSAFE: RegExp

export function canonicalPath(filePath: string, platform?: NodeJS.Platform): string
export function isSamePath(left: string, right: string, platform?: NodeJS.Platform): boolean
export function isMainModule(
  moduleUrl: string | URL,
  argv?: readonly string[],
  platform?: NodeJS.Platform,
): boolean
export function assertCmdSafeArgs(args: readonly string[]): void
export function quoteCmdArg(arg: string): string
export function windowsCmdInvocation(
  executable: string,
  args: readonly string[],
  env?: NodeJS.ProcessEnv,
): Invocation
export function findOnPath(
  command: string,
  env?: NodeJS.ProcessEnv,
  platform?: NodeJS.Platform,
): string | undefined
export function resolveCommand(
  name: string,
  env?: NodeJS.ProcessEnv,
  platform?: NodeJS.Platform,
): string | undefined
export function isWindowsBatch(file: string, platform?: NodeJS.Platform): boolean
export function invocationFor(
  executable: string,
  args: readonly string[],
  options?: { env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform },
): Invocation
export function runProcess(
  command: string,
  args: readonly string[],
  options?: RunOptions & { spawnOptions?: Invocation['spawnOptions'] },
): Promise<RunResult>
export function isPnpmJsEntry(execPath: string | undefined): boolean
export function pnpmInvocation(
  args: readonly string[],
  options?: { env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform },
): Invocation
export function vitestInvocation(args: readonly string[]): Invocation
export function dshInvocation(
  args: readonly string[],
  options?: { env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform; dshBin?: string },
): Invocation
export function runPnpm(args: readonly string[], options?: RunOptions): Promise<RunResult>
export function runVitest(args: readonly string[], options?: RunOptions): Promise<RunResult>
export function runDsh(args: readonly string[], options?: DshRunOptions): Promise<RunResult>
