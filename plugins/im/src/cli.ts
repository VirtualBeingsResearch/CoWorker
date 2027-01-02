import { createImRuntime, inspectPairingCode, type ImDiagnoseContext } from '@coworker/im-runtime'
import { resolveImStoragePaths } from './storage.js'

export interface ImCliCommandContext {
  /** Instance data root where legacy `im/` may live. */
  readonly dataDir: string
  /** Isolated plugin data directory (`<dataDir>/plugins/builtin_im`) for fresh instances. */
  readonly pluginDataDir?: string
  /** Public endpoints advertised by the node. */
  readonly endpoints?: readonly string[]
  /** Connectivity facts forwarded into `diagnose()` for `status` / `doctor`. */
  readonly diagnoseContext?: ImDiagnoseContext
  /** Output sinks (default `process.stdout.write` / `process.stderr.write`). */
  readonly stdout?: (text: string) => void
  readonly stderr?: (text: string) => void
}

/**
 * Runs `coworker im <inspect <code> | status | doctor>` against the plugin-owned
 * IM runtime. Returns the process exit code instead of mutating `process` so
 * tests and embedders can invoke it directly.
 */
export async function runImCliCommand(
  args: readonly string[],
  context: ImCliCommandContext,
): Promise<number> {
  const argv = args[0] === 'im' ? args.slice(1) : args
  const sub = argv[0] ?? ''
  const stdout = context.stdout ?? ((text: string) => process.stdout.write(text))
  const stderr = context.stderr ?? ((text: string) => process.stderr.write(text))

  if (sub === 'inspect') {
    const code = argv.slice(1).find((arg) => !arg.startsWith('-')) ?? ''
    const inspection = await inspectPairingCode(code)
    stdout(`${JSON.stringify(inspection, null, 2)}\n`)
    return inspection.valid ? 0 : 1
  }

  if (sub === 'status' || sub === 'doctor') {
    const storage = resolveImStoragePaths({
      dataDir: context.dataDir,
      pluginDataDir: context.pluginDataDir,
    })
    const imRuntime = await createImRuntime({
      dataDir: storage.dataDir,
      endpoints: [...(context.endpoints ?? [])],
    })
    try {
      const diagnosis = await imRuntime.diagnose(context.diagnoseContext ?? {})
      const output =
        sub === 'status' ? { node: diagnosis.node, peer_count: diagnosis.peers.length } : diagnosis
      stdout(`${JSON.stringify(output, null, 2)}\n`)
      return 0
    } finally {
      await imRuntime.close()
    }
  }

  stderr('Usage: coworker im <inspect <code> | status | doctor> [--json]\n')
  return 2
}
