import { createHash } from 'node:crypto'
import path from 'node:path'
import type { HumanCredentials } from '../im/identity.js'
import {
  adminToken,
  canPairRemotely,
  getPairingCode,
  pairOwned,
  remoteOrigin,
  type OwnedEndpoint,
  type PairingIm,
} from './admin.js'
import {
  record,
  WorkbenchError,
  type ModelSelection,
  type PairState,
  type WorkbenchModelOptions,
  type WorkbenchStatus,
} from './contracts.js'
import { BundledRuntime } from './bundledRuntime.js'
import { discoverLocalCoworkerEntry } from './discovery.js'
import { startModelBridge, type WorkbenchLlm } from './llm.js'
import { launchLocal, type LocalChild } from './local.js'
import { WorkbenchCommands, type WorkbenchAgents } from './commands.js'
import { LocalWorkbenchProtocol } from './protocol.js'

export type { WorkbenchAgents } from './commands.js'

export { WorkbenchError } from './contracts.js'
export type { WorkbenchLlm } from './llm.js'

type Credentials = HumanCredentials & {
  readRecord(key: string): Promise<{ kind: string; payload?: unknown } | undefined>
  deleteRecord(key: string): Promise<void>
}

interface WorkbenchOptions {
  profileDirectory: string
  credentials: Credentials
  openIm: () => Promise<PairingIm>
  localEntryPoint?: string
  pluginPackageDir?: string
  llm?: WorkbenchLlm
  agents?: WorkbenchAgents
}

type LocalRun = {
  controller: AbortController
  model?: ModelSelection
  endpoint?: OwnedEndpoint
  child?: LocalChild
  bridge?: Awaited<ReturnType<typeof startModelBridge>>
  protocol?: {
    transport: LocalWorkbenchProtocol
    commands: WorkbenchCommands
    closing?: Promise<void>
  }
  task?: Promise<void>
  stopping?: Promise<void>
}

const CONTROL_KEYS = new Set([
  'status',
  'reviewCount',
  'models',
  'start',
  'stop',
  'saveRemote',
  'removeRemote',
  'pair',
  'enableCommands',
  'disableCommands',
  'reviewCommand',
])

function cleanId(input: unknown): input is string {
  return (
    typeof input === 'string' &&
    input.length > 0 &&
    input.length <= 256 &&
    Array.from(input).every((character) => character >= ' ' && character !== '\x7f')
  )
}

function errorCode(error: unknown) {
  return error instanceof WorkbenchError ? error.code : 'unavailable'
}

export class Workbench {
  private readonly key: string
  private readonly bundledRuntime: BundledRuntime
  private readonly lifetime = new AbortController()
  private readonly tasks = new Set<Promise<unknown>>()
  private local?: LocalRun
  private state: WorkbenchStatus['local']['state'] = 'stopped'
  private localPair: PairState = 'idle'
  private remotePair: PairState = 'idle'
  private remoteBusy = false

  constructor(private readonly options: WorkbenchOptions) {
    if (!path.isAbsolute(options.profileDirectory)) throw new WorkbenchError('invalid_request')
    const id = createHash('sha256').update(options.profileDirectory).digest('hex')
    this.key = `coworker-im/remote-${id}`
    this.bundledRuntime = new BundledRuntime(options.profileDirectory, options.pluginPackageDir)
  }

  async close(): Promise<void> {
    this.lifetime.abort()
    await this.stopLocal()
    await Promise.allSettled([...this.tasks])
    await this.bundledRuntime.close()
  }

  call(operation: string, payload: unknown, signal: AbortSignal): Promise<unknown> {
    const work = this.dispatch(operation, payload, AbortSignal.any([signal, this.lifetime.signal]))
    this.tasks.add(work)
    void work.then(
      () => this.tasks.delete(work),
      () => this.tasks.delete(work),
    )
    return work
  }

  private async dispatch(
    operation: string,
    payload: unknown,
    signal: AbortSignal,
  ): Promise<unknown> {
    signal.throwIfAborted()
    const name = operation.slice('workbench.'.length)
    if (!operation.startsWith('workbench.') || !CONTROL_KEYS.has(name) || !record(payload))
      throw new WorkbenchError('invalid_request')
    switch (name) {
      case 'reviewCount':
        return this.local?.protocol?.transport.active ? this.local.protocol.commands.reviewCount : 0
      case 'models':
        if (payload.provider !== undefined && !cleanId(payload.provider))
          throw new WorkbenchError('invalid_request')
        return this.models(payload.provider)
      case 'start':
        await this.startLocal(payload, signal)
        break
      case 'stop':
        await this.stopLocal()
        break
      case 'enableCommands':
        await this.enableCommands(signal)
        break
      case 'disableCommands':
        if (this.local) await this.closeCommands(this.local)
        break
      case 'reviewCommand':
        if (!this.local?.protocol) throw new WorkbenchError('command_request_expired')
        this.local.protocol.commands.ownerDecision(payload.id, payload.decision)
        break
      case 'saveRemote':
        await this.withRemote(async () => {
          const endpoint = {
            origin: remoteOrigin(payload.url),
            adminToken: adminToken(payload.adminToken),
          }
          const pairingCode = await getPairingCode(endpoint, signal)
          signal.throwIfAborted()
          await this.options.credentials.modifyRecord(this.key, async () => ({
            kind: 'grant',
            payload: endpoint,
          }))
          this.remotePair = await this.pair(endpoint, signal, pairingCode)
        })
        break
      case 'removeRemote':
        await this.withRemote(async () => {
          await this.options.credentials.deleteRecord(this.key)
          this.remotePair = 'idle'
        })
        break
      case 'pair':
        if (payload.target === 'local') {
          const local = this.local
          if (!local?.endpoint || this.state !== 'running')
            throw new WorkbenchError('local_unconfigured')
          const outcome = await this.pair(
            local.endpoint,
            AbortSignal.any([signal, local.controller.signal]),
          )
          if (this.local === local) this.localPair = outcome
        } else if (payload.target === 'remote') {
          await this.withRemote(async () => {
            const remote = await this.readRemote()
            if (!remote) throw new WorkbenchError('remote_unconfigured')
            this.remotePair = await this.pair(remote, signal)
          })
        } else throw new WorkbenchError('invalid_request')
    }
    return this.status()
  }

  private async enableCommands(signal: AbortSignal) {
    const local = this.local
    if (!local?.child || !local.endpoint || this.state !== 'running' || !this.options.agents) {
      throw new WorkbenchError('command_bridge_unavailable')
    }
    if (local.protocol) throw new WorkbenchError('local_busy')
    const transport = new LocalWorkbenchProtocol(
      local.endpoint.origin,
      local.child.communicationToken,
    )
    const commands = new WorkbenchCommands(
      transport,
      local.child.workspace,
      this.options.agents,
      local.model,
    )
    local.protocol = { transport, commands }
    try {
      await transport.open(
        (frame) => commands.receive(frame),
        () => {
          void this.closeCommands(local)
        },
        AbortSignal.any([signal, local.controller.signal]),
      )
    } catch (error) {
      await this.closeCommands(local)
      throw error instanceof WorkbenchError
        ? error
        : new WorkbenchError('command_bridge_unavailable')
    }
  }

  private async closeCommands(local: LocalRun) {
    const protocol = local.protocol
    if (!protocol) return
    protocol.closing ??= Promise.allSettled([
      protocol.commands.close(),
      protocol.transport.close(),
    ]).then(() => {
      if (local.protocol === protocol) local.protocol = undefined
    })
    await protocol.closing
  }

  private async withRemote(use: () => Promise<void>): Promise<void> {
    if (this.remoteBusy) throw new WorkbenchError('local_busy')
    this.remoteBusy = true
    try {
      await use()
    } finally {
      this.remoteBusy = false
    }
  }

  private async readRemote(): Promise<OwnedEndpoint | undefined> {
    const stored = await this.options.credentials.readRecord(this.key)
    if (stored?.kind !== 'grant' || !record(stored.payload)) return
    return {
      origin: remoteOrigin(stored.payload.origin),
      adminToken: adminToken(stored.payload.adminToken),
    }
  }

  private localEntryPoint() {
    const { localEntryPoint, pluginPackageDir } = this.options
    return pluginPackageDir
      ? discoverLocalCoworkerEntry({ configuredEntry: localEntryPoint, pluginPackageDir })
      : localEntryPoint
  }

  private async status(): Promise<WorkbenchStatus> {
    const [remote, entryPoint] = await Promise.all([this.readRemote(), this.localEntryPoint()])
    const canPair = remote ? await this.options.openIm().then(canPairRemotely, () => false) : false
    return {
      local: {
        configured: Boolean(entryPoint),
        state: this.state,
        pairing: this.localPair,
        ...(this.local?.endpoint ? { adminUrl: `${this.local.endpoint.origin}/admin` } : {}),
        ...(this.local?.model ? { model: this.local.model } : {}),
        ...(this.state === 'running' && this.options.agents
          ? {
              commandBridge: {
                active: this.local?.protocol?.transport.active ?? false,
                reviews: this.local?.protocol?.commands.reviews ?? [],
              },
            }
          : {}),
      },
      ...(remote
        ? {
            remote: {
              adminUrl: `${remote.origin}/admin`,
              pairing: canPair ? this.remotePair : 'pairing_unreachable',
              canPair,
            },
          }
        : {}),
      llmAvailable: Boolean(this.options.llm),
    }
  }

  private async models(provider?: string): Promise<WorkbenchModelOptions> {
    const llm = this.options.llm
    if (!llm) throw new WorkbenchError('model_unavailable')
    try {
      const providers = llm
        .listProviders()
        .filter(({ id }) => cleanId(id))
        .map(({ id, name }) => ({ id, name }))
      if (provider && !providers.some(({ id }) => id === provider)) throw new Error()
      const models = provider
        ? (await llm.listModels(provider))
            .filter(({ id }) => cleanId(id))
            .map(({ id, name }) => ({ id, name }))
        : []
      return { providers, models }
    } catch {
      throw new WorkbenchError('model_unavailable')
    }
  }

  private async pair(
    endpoint: OwnedEndpoint,
    signal: AbortSignal,
    pairingCode?: string,
  ): Promise<PairState> {
    try {
      const im = await this.options.openIm()
      signal.throwIfAborted()
      await pairOwned(endpoint, im, signal, pairingCode)
      return 'paired'
    } catch (error) {
      return errorCode(error)
    }
  }

  private async startLocal(payload: Record<string, unknown>, request: AbortSignal): Promise<void> {
    if (this.local) throw new WorkbenchError('local_busy')
    const token = adminToken(payload.adminToken)
    if (token.length < 16) throw new WorkbenchError('invalid_request')
    let model: ModelSelection | undefined
    if (payload.model !== undefined) {
      if (
        !record(payload.model) ||
        !cleanId(payload.model.provider) ||
        !cleanId(payload.model.model)
      )
        throw new WorkbenchError('invalid_request')
      model = { provider: payload.model.provider, model: payload.model.model }
    }
    const local: LocalRun = { controller: new AbortController(), ...(model ? { model } : {}) }
    this.local = local
    this.localPair = 'idle'
    this.state = 'starting'
    const signal = AbortSignal.any([request, local.controller.signal])
    const launch = async () => {
      const discovered = await this.localEntryPoint()
      signal.throwIfAborted()
      if (!discovered) throw new WorkbenchError('local_unconfigured')
      const entryPoint = await this.bundledRuntime.prepare(discovered)
      signal.throwIfAborted()
      if (model) {
        const llm = this.options.llm
        if (
          !llm ||
          !(await this.models(model.provider)).models.some(({ id }) => id === model.model)
        )
          throw new WorkbenchError('model_unavailable')
        signal.throwIfAborted()
        local.bridge = await startModelBridge(llm, model)
      }
      local.child = await launchLocal(
        {
          entryPoint,
          adminToken: token,
          dataDirectory: path.join(this.options.profileDirectory, 'coworker-workbench', 'local'),
          ...(local.bridge ? { upstream: local.bridge } : {}),
        },
        signal,
      )
      const origin = await Promise.race([local.child.origin, aborted(signal)])
      signal.throwIfAborted()
      local.endpoint = { origin, adminToken: token }
      this.state = 'running'
      void local.child.done.then(async () => {
        if (this.local !== local || local.stopping) return
        local.controller.abort()
        await Promise.all([this.closeCommands(local), local.bridge?.close()])
        if (this.local !== local || local.stopping) return
        this.local = undefined
        this.localPair = 'idle'
        this.state = 'failed'
      })
      const result = await this.pair(local.endpoint, signal)
      if (this.local === local && !local.stopping) this.localPair = result
    }
    local.task = launch()
    try {
      await local.task
    } catch (error) {
      if (!local.stopping) {
        await this.stopLocal()
        this.state = 'failed'
      }
      throw new WorkbenchError(error instanceof WorkbenchError ? error.code : 'local_start_failed')
    }
  }

  private async stopLocal(): Promise<void> {
    const local = this.local
    if (!local) {
      this.state = 'stopped'
      return
    }
    local.stopping ??= (async () => {
      this.state = 'stopping'
      local.controller.abort()
      await local.task?.catch(() => undefined)
      await this.closeCommands(local)
      await Promise.all([local.child?.stop(), local.bridge?.close()])
      if (this.local !== local) return
      this.local = undefined
      this.state = 'stopped'
      this.localPair = 'idle'
    })()
    return local.stopping
  }
}

function aborted(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    if (signal.aborted) reject(signal.reason)
    else signal.addEventListener('abort', () => reject(signal.reason), { once: true })
  })
}
