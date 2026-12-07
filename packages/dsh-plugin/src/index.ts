import { createHash } from 'node:crypto'
import path from 'node:path'
import { HumanImRuntime, type HumanCredentials } from './host/im/runtime.js'
import { createImRpc, type RpcPeer } from './host/rpc.js'
import { createImFetch } from './host/fetch.js'
import { IM_ROUTE } from './wire.js'

export const name = '@virtualbeings/dsh-plugin-coworker-im'
export const inject = ['connection', 'credentials', 'profileContext']

interface PluginContext {
  credentials: HumanCredentials
  profileContext: { dir: string }
  connection: {
    browserPeer: RpcPeer
    admit(request: Request): { peer: RpcPeer } | { rejection: 401 | 403 }
    fetch: {
      register(route: {
        path: string
        methods: ['POST']
        requestBody: 'streaming'
        fetch(request: Request): Promise<Response>
      }): () => Promise<void>
    }
  }
  effect(setup: () => () => Promise<void>, label: string): void
}

export function apply(ctx: PluginContext): void {
  const profile = ctx.profileContext.dir
  if (!path.isAbsolute(profile)) throw new Error('invalid_profile_directory')
  // The DSH credentials provider may be shared across profiles.
  const profileId = createHash('sha256').update(profile).digest('hex')
  const connection = ctx.connection
  const credentials = ctx.credentials
  let disposed = false
  let runtime: Promise<HumanImRuntime> | undefined
  const open = () => {
    if (disposed) return Promise.reject(new Error('unavailable'))
    runtime ??= HumanImRuntime.start({
      credentials,
      credentialKey: `coworker-im/human-${profileId}`,
      databasePath: path.join(profile, 'coworker-im', 'messages.sqlite'),
    }).catch((error: unknown) => {
      runtime = undefined
      throw error
    })
    return runtime
  }
  const browserPeerId = connection.browserPeer.id
  const unregister = connection.fetch.register({
    path: IM_ROUTE,
    methods: ['POST'],
    requestBody: 'streaming',
    fetch: createImFetch((request) => connection.admit(request), createImRpc(browserPeerId, open)),
  })
  ctx.effect(() => {
    // Keep receiving while the panel is closed. An interactive request can
    // retry startup if the initial attempt failed.
    void open().catch(() => undefined)
    return async () => {
      disposed = true
      const draining = unregister()
      try {
        if (runtime) await (await runtime.catch(() => undefined))?.close()
      } finally {
        await draining
      }
    }
  }, 'coworker-im: human node')
}
