import { createHash, randomBytes } from 'node:crypto'
import path from 'node:path'
import type { HumanCredentials } from '../im/identity.js'
import {
  adminToken,
  canPairRemotely,
  getPairingOffer,
  pairOwned,
  remoteOrigin,
  type OwnedEndpoint,
  type PairingIm,
  type RemoteIdentity,
} from './admin.js'
import {
  record,
  WorkbenchError,
  type ModelSelection,
  type PairState,
  type WorkbenchModelOptions,
  type WorkbenchInstanceStatus,
  type WorkbenchStatus,
} from './contracts.js'
import { BundledRuntime } from './bundledRuntime.js'
import { discoverLocalCoworker } from './discovery.js'
import { startModelBridge, type WorkbenchLlm } from './llm.js'
import { launchLocal, type LocalChild } from './local.js'
import { WorkbenchCommands, type WorkbenchAgents } from './commands.js'
import { InstanceRegistry, validInstanceId, type InstanceConfig } from './registry.js'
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

interface InstanceOptions extends WorkbenchOptions {
  remoteKey: string
  localKey: string
  dataDirectory: string
  bundledRuntime: BundledRuntime
  config: InstanceConfig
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
  'localAdminToken',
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

type RemoteBinding = OwnedEndpoint & { identity?: RemoteIdentity }

function remoteBinding(
  stored: Awaited<ReturnType<Credentials['readRecord']>>,
): RemoteBinding | undefined {
  if (stored?.kind !== 'grant' || !record(stored.payload)) return
  const { origin, adminToken: token, identity } = stored.payload
  if (
    identity !== undefined &&
    (!record(identity) ||
      typeof identity.nodeId !== 'string' ||
      !/^im_[A-Za-z0-9_-]{12}$/.test(identity.nodeId) ||
      typeof identity.publicKey !== 'string' ||
      !/^[A-Za-z0-9_-]{43}$/.test(identity.publicKey))
  ) {
    throw new WorkbenchError('unavailable')
  }
  return {
    origin: remoteOrigin(origin),
    adminToken: adminToken(token),
    ...(identity
      ? { identity: { nodeId: identity.nodeId as string, publicKey: identity.publicKey as string } }
      : {}),
  }
}

function checkRemoteBinding(
  current: RemoteBinding | undefined,
  origin: string,
  identity?: RemoteIdentity,
) {
  if (
    current &&
    (current.origin !== origin ||
      (identity &&
        current.identity &&
        (current.identity.nodeId !== identity.nodeId ||
          current.identity.publicKey !== identity.publicKey)))
  ) {
    throw new WorkbenchError('remote_identity_changed')
  }
}

function errorCode(error: unknown) {
  return error instanceof WorkbenchError ? error.code : 'unavailable'
}

class InstanceWorkbench {
  private readonly key: string
  private readonly lifetime = new AbortController()
  private readonly tasks = new Set<Promise<unknown>>()
  private local?: LocalRun
  private state: WorkbenchStatus['local']['state'] = 'stopped'
  private localFailure?: WorkbenchStatus['local']['failure']
  private localPair: PairState = 'idle'
  private remotePair: PairState = 'idle'
  private remoteBusy = false

  constructor(private readonly options: InstanceOptions) {
    this.key = options.remoteKey
  }

  updateConfig(config: InstanceConfig) {
    this.options.config = config
  }

  get busy() {
    return Boolean(this.local || this.remoteBusy)
  }

  async close(): Promise<void> {
    this.lifetime.abort()
    await this.stopLocal()
    await Promise.allSettled([...this.tasks])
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
      case 'status':
        return this.status()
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
        this.localFailure = undefined
        await this.stopLocal()
        break
      case 'localAdminToken': {
        const endpoint = this.local?.endpoint
        if (
          !endpoint ||
          this.state !== 'running' ||
          payload.adminUrl !== `${endpoint.origin}/admin`
        )
          throw new WorkbenchError('local_unconfigured')
        return endpoint.adminToken
      }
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
          checkRemoteBinding(await this.readRemote(), endpoint.origin)
          const { code, nodeId, publicKey } = await getPairingOffer(endpoint, signal)
          const identity = { nodeId, publicKey }
          await this.options.credentials.modifyRecord(this.key, async (current) => {
            signal.throwIfAborted()
            checkRemoteBinding(remoteBinding(current), endpoint.origin, identity)
            return { kind: 'grant', payload: { ...endpoint, identity } }
          })
          this.remotePair = await this.pair(endpoint, signal, code)
        })
        break
      case 'removeRemote':
        await this.withRemote(async () => {
          if (payload.expected !== undefined) {
            const expected = payload.expected
            if (
              !record(expected) ||
              typeof expected.origin !== 'string' ||
              (expected.nodeId !== null && typeof expected.nodeId !== 'string')
            )
              throw new WorkbenchError('invalid_request')
            const current = await this.readRemote()
            if (
              !current ||
              current.origin !== expected.origin ||
              (current.identity?.nodeId ?? null) !== expected.nodeId
            )
              throw new WorkbenchError('remote_binding_changed')
          }
          signal.throwIfAborted()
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
            const { code, nodeId, publicKey } = await getPairingOffer(remote, signal)
            const identity = { nodeId, publicKey }
            checkRemoteBinding(remote, remote.origin, identity)
            if (!remote.identity) {
              await this.options.credentials.modifyRecord(this.key, async (currentRecord) => {
                signal.throwIfAborted()
                const current = remoteBinding(currentRecord)
                if (!current || current.adminToken !== remote.adminToken)
                  throw new WorkbenchError('remote_unconfigured')
                checkRemoteBinding(current, remote.origin, identity)
                return { kind: 'grant', payload: { ...current, identity } }
              })
            }
            this.remotePair = await this.pair(remote, signal, code)
          })
        } else throw new WorkbenchError('invalid_request')
    }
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

  private async readRemote(): Promise<RemoteBinding | undefined> {
    return remoteBinding(await this.options.credentials.readRecord(this.key))
  }

  private localEntryPoint() {
    const { localEntryPoint, pluginPackageDir, config } = this.options
    const configuredEntry = config.entryPoint ?? localEntryPoint
    return discoverLocalCoworker({ configuredEntry, pluginPackageDir: pluginPackageDir ?? '' })
  }

  private async status(): Promise<WorkbenchStatus> {
    const [remote, entryPoint] = await Promise.all([
      this.options.config.kind === 'remote' ? this.readRemote() : undefined,
      this.options.config.kind === 'local' ? this.localEntryPoint() : undefined,
    ])
    const im = remote ? await this.options.openIm().catch(() => undefined) : undefined
    const canPair = im ? canPairRemotely(im) : false
    let savedPeer = false
    if (im && remote?.identity) {
      try {
        savedPeer = im.hasPeerIdentity(remote.identity.nodeId, remote.identity.publicKey)
      } catch {
        // The roster is supplementary to the management binding.
      }
    }
    return {
      local: {
        configured: Boolean(entryPoint),
        ...(entryPoint
          ? { entrySource: entryPoint.source, resolvedEntryPoint: entryPoint.entry }
          : {}),
        state: this.state,
        ...(this.localFailure ? { failure: this.localFailure } : {}),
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
              ...(remote.identity ? { nodeId: remote.identity.nodeId } : {}),
              ...(savedPeer ? { savedPeer: true } : {}),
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
    request.throwIfAborted()
    if (payload.background !== undefined && typeof payload.background !== 'boolean')
      throw new WorkbenchError('invalid_request')
    const background = payload.background === true
    if (this.local) throw new WorkbenchError('local_busy')
    const requestedToken =
      payload.adminToken === undefined ? undefined : adminToken(payload.adminToken)
    if (requestedToken !== undefined && requestedToken.length < 16)
      throw new WorkbenchError('invalid_request')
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
    this.localFailure = undefined
    this.state = 'starting'
    const signal = background
      ? local.controller.signal
      : AbortSignal.any([request, local.controller.signal])
    const launch = async () => {
      const discovered = await this.localEntryPoint()
      signal.throwIfAborted()
      if (!discovered) throw new WorkbenchError('local_unconfigured')
      const entryPoint = await this.options.bundledRuntime.prepare(discovered.entry)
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
      const stored = await this.options.credentials.modifyRecord(
        this.options.localKey,
        async (current) => {
          signal.throwIfAborted()
          if (current && requestedToken === undefined) return undefined
          return { kind: 'api-key', key: requestedToken ?? randomBytes(32).toString('base64url') }
        },
      )
      signal.throwIfAborted()
      if (
        stored?.kind !== 'api-key' ||
        typeof stored.key !== 'string' ||
        !/^[\x21-\x7e]{16,4096}$/.test(stored.key)
      )
        throw new WorkbenchError('unavailable')
      const token = stored.key
      local.child = await launchLocal(
        {
          entryPoint,
          adminToken: token,
          dataDirectory: this.options.dataDirectory,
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
        this.localFailure = 'local_start_failed'
      })
      const result = await this.pair(local.endpoint, signal)
      if (this.local === local && !local.stopping) this.localPair = result
    }
    local.task = launch()
    const completion = local.task.catch(async (error: unknown) => {
      const code = error instanceof WorkbenchError ? error.code : 'local_start_failed'
      if (this.local === local && !local.stopping) {
        await this.stopLocal()
        if (!this.local) {
          this.state = 'failed'
          this.localFailure = code
        }
      }
      throw new WorkbenchError(code)
    })
    if (background) {
      // Accepted starts belong to the managed instance, not the browser request.
      void completion.catch(() => undefined)
      return
    }
    await completion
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

export class Workbench {
  private readonly registry: InstanceRegistry
  private readonly bundledRuntime: BundledRuntime
  private readonly profileId: string
  private readonly lifetime = new AbortController()
  private readonly instances = new Map<string, InstanceWorkbench>()
  private readonly changes = new Set<string>()
  private readonly tasks = new Set<Promise<unknown>>()

  constructor(private readonly options: WorkbenchOptions) {
    if (!path.isAbsolute(options.profileDirectory)) throw new WorkbenchError('invalid_request')
    this.profileId = createHash('sha256').update(options.profileDirectory).digest('hex')
    this.registry = new InstanceRegistry(options.profileDirectory)
    this.bundledRuntime = new BundledRuntime(options.profileDirectory, options.pluginPackageDir)
  }

  private credentialKey(id: string) {
    const legacy = `coworker-im/remote-${this.profileId}`
    return id === 'remote-default' ? legacy : `${legacy}/${id}`
  }

  private localCredentialKey(id: string) {
    return `coworker-im/local-admin-${this.profileId}/${id}`
  }

  private instance(config: InstanceConfig): InstanceWorkbench {
    const existing = this.instances.get(config.id)
    if (existing) return existing
    const root = path.join(this.options.profileDirectory, 'coworker-workbench')
    const dataDirectory =
      config.id === 'local-default'
        ? path.join(root, 'local')
        : path.join(root, 'instances', config.id)
    const created = new InstanceWorkbench({
      ...this.options,
      config,
      remoteKey: this.credentialKey(config.id),
      localKey: this.localCredentialKey(config.id),
      dataDirectory,
      bundledRuntime: this.bundledRuntime,
    })
    this.instances.set(config.id, created)
    return created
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

  async close(): Promise<void> {
    this.lifetime.abort()
    await Promise.allSettled([...this.instances.values()].map((instance) => instance.close()))
    await Promise.allSettled([...this.tasks])
    await this.bundledRuntime.close()
  }

  private async status(signal: AbortSignal): Promise<WorkbenchStatus> {
    const configs = await this.registry.list()
    signal.throwIfAborted()
    const entries = await Promise.all(
      configs.map(async (config): Promise<WorkbenchInstanceStatus> => {
        const instance = this.instance(config)
        if (config.kind === 'local') {
          const { local } = (await instance.call('workbench.status', {}, signal)) as WorkbenchStatus
          return { ...config, kind: 'local', local }
        }
        try {
          const { remote } = (await instance.call(
            'workbench.status',
            {},
            signal,
          )) as WorkbenchStatus
          return { ...config, kind: 'remote', ...(remote ? { remote } : {}) }
        } catch {
          signal.throwIfAborted()
          return { ...config, kind: 'remote', bindingUnavailable: true }
        }
      }),
    )
    const local = entries.find((entry) => entry.kind === 'local' && entry.id === 'local-default')
    const remote = entries.find((entry) => entry.kind === 'remote' && entry.id === 'remote-default')
    return {
      local:
        local?.kind === 'local'
          ? local.local
          : { configured: false, state: 'stopped', pairing: 'idle' },
      ...(remote?.kind === 'remote' && remote.remote ? { remote: remote.remote } : {}),
      llmAvailable: Boolean(this.options.llm),
      instances: entries,
    }
  }

  private async dispatch(
    operation: string,
    payload: unknown,
    signal: AbortSignal,
  ): Promise<unknown> {
    signal.throwIfAborted()
    if (!operation.startsWith('workbench.') || !record(payload))
      throw new WorkbenchError('invalid_request')
    const action = operation.slice('workbench.'.length)
    if (action === 'status') return this.status(signal)
    if (action === 'reviewCount') {
      const configs = await this.registry.list()
      signal.throwIfAborted()
      const counts = await Promise.all(
        configs
          .filter((config) => config.kind === 'local')
          .map((config) => this.instance(config).call(operation, {}, signal)),
      )
      return counts.reduce<number>((sum, count) => sum + (typeof count === 'number' ? count : 0), 0)
    }
    if (action === 'addInstance') {
      if (payload.kind !== 'local' && payload.kind !== 'remote')
        throw new WorkbenchError('invalid_request')
      if (typeof payload.name !== 'string') throw new WorkbenchError('invalid_request')
      const created = await this.registry.add(payload.kind, payload.name)
      return { ...(await this.status(signal)), createdInstanceId: created.id }
    }
    const configs = await this.registry.list()
    signal.throwIfAborted()
    if (action === 'models') {
      const local = configs.find((config) => config.kind === 'local')
      if (!local) throw new WorkbenchError('model_unavailable')
      return this.instance(local).call(operation, payload, signal)
    }
    const id =
      payload.instanceId ??
      (action === 'saveRemote' ||
      action === 'removeRemote' ||
      (action === 'pair' && payload.target === 'remote')
        ? 'remote-default'
        : 'local-default')
    if (!validInstanceId(id)) throw new WorkbenchError('invalid_request')
    const config = configs.find((candidate) => candidate.id === id)
    if (!config) throw new WorkbenchError('invalid_request')
    if (this.changes.has(id)) throw new WorkbenchError('local_busy')
    const instance = this.instance(config)
    if (action === 'updateInstance' || action === 'removeInstance') {
      if (payload.instanceId === undefined || instance.busy) throw new WorkbenchError('local_busy')
      this.changes.add(id)
      try {
        if (action === 'updateInstance') {
          if (payload.name !== undefined && typeof payload.name !== 'string')
            throw new WorkbenchError('invalid_request')
          if (
            payload.entryPoint !== undefined &&
            payload.entryPoint !== null &&
            typeof payload.entryPoint !== 'string'
          )
            throw new WorkbenchError('invalid_request')
          const updated = await this.registry.update(id, {
            ...(payload.name === undefined ? {} : { name: payload.name }),
            ...(payload.entryPoint === undefined ? {} : { entryPoint: payload.entryPoint }),
          })
          instance.updateConfig(updated)
        } else {
          const key =
            config.kind === 'remote' ? this.credentialKey(id) : this.localCredentialKey(id)
          await this.registry.remove(id, () => this.options.credentials.deleteRecord(key))
          await instance.close()
          this.instances.delete(id)
        }
      } finally {
        this.changes.delete(id)
      }
      return this.status(signal)
    }
    const allowed =
      config.kind === 'local'
        ? [
            'start',
            'stop',
            'localAdminToken',
            'pair',
            'enableCommands',
            'disableCommands',
            'reviewCommand',
          ]
        : ['saveRemote', 'removeRemote', 'pair']
    if (!allowed.includes(action)) throw new WorkbenchError('invalid_request')
    if (action === 'localAdminToken') return instance.call(operation, payload, signal)
    await instance.call(
      operation,
      { ...payload, ...(action === 'pair' ? { target: config.kind } : {}) },
      signal,
    )
    return this.status(signal)
  }
}

function aborted(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    if (signal.aborted) reject(signal.reason)
    else signal.addEventListener('abort', () => reject(signal.reason), { once: true })
  })
}
