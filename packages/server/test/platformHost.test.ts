/**
 * The collaboration platform on a CoWorker server (TC-HOST-02).
 *
 * What is put together here is what the server's entry point puts together:
 * the store is opened before the node starts, the node keeps its state there,
 * the platform answers on the port everything else answers on, and the
 * console's stream hub is told which two paths under `/ws` are not its own.
 * What stands in for the console is a listener that notes what it was asked.
 *
 * PostgreSQL is asked for only when `PLATFORM_TEST_DATABASE_URL` names one:
 * the one-time carry of the node's state to it is tried on a schema made for
 * the run, and dropped with it.
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { serve } from '@hono/node-server'
import {
  CommunicationTokenRegistry,
  createImRuntime,
  loadConfig,
  tr,
  type ImRuntime,
} from '@coworker/core'
import { actorOf } from '@coworker/platform-core'
import { COLLAB_PATH, EVENTS_PATH } from '@coworker/platform-core/host'
import { MemoryStorage } from '@virtualbeings/im-proto/storage-memory'
import { SqliteStorage } from '@virtualbeings/im-proto/storage-sqlite'
import WebSocket from 'ws'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createRuntimeFromConfig } from '../src/index.js'
import {
  COWORKER_HANDLE,
  coworkerSpaces,
  isPlatformRequest,
  openCoworkerPlatform,
  openPlatformStore,
  PlatformHostError,
  platformOrigin,
  type CoworkerPlatformHost,
} from '../src/platformHost.js'
import { carryImState, stateCarriedAway } from '../src/platformState.js'
import { StreamHub } from '../src/streamHub.js'
import {
  api,
  openAccount,
  whoIs,
  type SignedIn,
  type WebClient,
} from '../../platform-core/test/host/browserSignIn.js'

const TOKEN = 'the-first-account-is-opened-with-this'
/** The client the CoWorker host tells its provider about: the platform's pages, under the console's. */
const WEB: WebClient = { client_id: 'coworker-web', redirect_uri: '/platform-ui/' }
const DATABASE = process.env['PLATFORM_TEST_DATABASE_URL']

const tmp = (): string => mkdtempSync(path.join(os.tmpdir(), 'coworker-platform-host-'))

const told = (dataDir: string, env: Record<string, string> = {}) =>
  loadConfig({
    COWORKER_PROFILE: 'desktop',
    COWORKER_DATA_DIR: dataDir,
    PLATFORM__ENABLED: 'true',
    PLATFORM__BOOTSTRAP_TOKEN: TOKEN,
    ...env,
  })

const problemsOf = async (run: () => Promise<unknown>): Promise<string[]> => {
  try {
    await run()
  } catch (error) {
    return error instanceof PlatformHostError
      ? [...error.problems]
      : [`not refused: ${String(error)}`]
  }
  return []
}

/** Waits for what is told of after a write, and gives up after a while. */
const until = async (ready: () => boolean, ms = 10_000): Promise<void> => {
  const by = Date.now() + ms
  while (!ready()) {
    if (Date.now() > by) throw new Error('Nothing arrived in time')
    await new Promise((done) => setTimeout(done, 25))
  }
}

const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const probe = createServer()
    probe.once('error', reject)
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as AddressInfo
      probe.close(() => resolve(port))
    })
  })

interface Running {
  url: string
  host: CoworkerPlatformHost
  im: ImRuntime
  hub: StreamHub
  /** What the console's listener was asked for, in order. */
  asked: string[]
  close(): Promise<void>
}

/** Starts the host as the server does, on the port given, and leaves the rest to a stand-in for the console. */
async function start(
  dataDir: string,
  port: number,
  name: string,
  env: Record<string, string> = {},
): Promise<Running> {
  const config = told(dataDir, env)
  const opening = await openPlatformStore(config, dataDir, { host: '127.0.0.1', port })
  const im = await createImRuntime({
    dataDir,
    name,
    storage: opening.store.kv,
    lifecycle: opening.lifecycle.hooks,
    actors: opening.actors.list,
  })
  const host = await openCoworkerPlatform({
    config,
    dataDir,
    im,
    opening,
  })
  const asked: string[] = []
  const hub = new StreamHub({ registrationsPath: path.join(dataDir, 'stream_registrations.json') })
  const server = serve(
    {
      fetch: () => new Response('the console', { headers: { 'content-type': 'text/plain' } }),
      hostname: '127.0.0.1',
      port,
      createServer: ((
        serverOptions: unknown,
        listener: (req: IncomingMessage, res: ServerResponse) => void,
      ) =>
        createServer(serverOptions as never, (request, response) => {
          if (host.answer(request, response)) return
          asked.push(request.url ?? '/')
          listener(request, response)
        })) as never,
    },
    undefined,
  )
  hub.attach(server as never, {
    tokens: new CommunicationTokenRegistry({ primaryToken: 'comm-tok', explicit: false }),
    except: [COLLAB_PATH, EVENTS_PATH],
  })
  const detach = host.attach(server as never)
  const url = `http://127.0.0.1:${port}`
  return {
    url,
    host,
    im,
    hub,
    asked,
    close: async () => {
      hub.closeAll()
      detach()
      ;(server as Server).closeAllConnections()
      await new Promise<void>((done) => server.close(() => done()))
      await host.close()
      await im.close()
    },
  }
}

/**
 * Whether the handshake on a socket to `pathname` was answered — by somebody,
 * whoever it is — and whether it was closed afterwards. A socket nobody
 * answers is left hanging, and never opens.
 */
const socketTo = (url: string, pathname: string): Promise<{ opened: boolean; closed: boolean }> =>
  new Promise((resolve) => {
    const socket = new WebSocket(`${url.replace('http', 'ws')}${pathname}`)
    const seen: { opened: boolean; closed: boolean } = { opened: false, closed: false }
    socket.on('open', () => {
      seen.opened = true
    })
    socket.on('close', () => {
      seen.closed = true
    })
    socket.on('error', () => {})
    setTimeout(() => {
      socket.terminate()
      resolve(seen)
    }, 1_200).unref?.()
  })

describe('the platform on a CoWorker server', () => {
  it('knows which requests are its own, by path alone', () => {
    for (const own of [
      '/platform',
      '/platform/',
      '/platform/v1/me',
      '/platform/health?x=1',
      // The single-page client, under the console's own address.
      '/platform-ui/',
      '/platform-ui',
      '/platform-ui/app.js',
      '/platform-ui?x=1',
      '/oauth/token',
      '/.well-known/openid-configuration',
      '/oauth/interaction/abc',
    ])
      expect(isPlatformRequest(own)).toBe(true)
    for (const others of [
      '/api/admin/config',
      '/api/bootstrap',
      '/a2a',
      '/ws/default',
      '/',
      '/oauthx',
      '/platform-old',
      '/platform-ui-2/',
      '/platform-uix/app.js',
      '/api/platform-ui/',
      '//platform',
      '/api/platform/v1/me',
    ])
      expect(isPlatformRequest(others)).toBe(false)
  })

  it('is reached at the address it was told, or at the server’s own', async () => {
    expect(platformOrigin({ publicUrl: 'https://team-a.example' }, '0.0.0.0', 3000)).toBe(
      'https://team-a.example',
    )
    expect(
      platformOrigin({ publicUrl: 'https://team-a.example/somewhere/' }, '0.0.0.0', 3000),
    ).toBe('https://team-a.example')
    expect(platformOrigin({ publicUrl: '' }, '0.0.0.0', 3000)).toBe('http://127.0.0.1:3000')
    expect(platformOrigin({ publicUrl: '' }, '::', 3000)).toBe('http://127.0.0.1:3000')
    expect(platformOrigin({ publicUrl: '' }, '127.0.0.1', 43123)).toBe('http://127.0.0.1:43123')
    expect(platformOrigin({ publicUrl: '' }, '::1', 3000)).toBe('http://[::1]:3000')
    for (const wrong of ['team-a.example', 'ftp://team-a.example', 'not an address'])
      expect(
        await problemsOf(() =>
          Promise.resolve(platformOrigin({ publicUrl: wrong }, '127.0.0.1', 3000)),
        ),
      ).toEqual([expect.stringContaining('PLATFORM__PUBLIC_URL is an http:// or https:// address')])
    expect(
      await problemsOf(() =>
        Promise.resolve(platformOrigin({ publicUrl: '' }, 'not a host', 3000)),
      ),
    ).toEqual([expect.stringContaining('give PLATFORM__PUBLIC_URL')])
  })

  it('says everything wrong with what it was told at once, and opens nothing', async () => {
    const dataDir = tmp()
    try {
      const problems = await problemsOf(() =>
        openPlatformStore(
          told(dataDir, {
            PLATFORM__STORAGE: 'postgres',
            PLATFORM__OAUTH_PROVIDERS: '[{"slug":"a"}]',
          }),
          dataDir,
          { host: '127.0.0.1', port: 3000 },
        ),
      )
      // Each thing wrong with the one provider listed is said too, by where it is.
      expect(problems).toEqual(
        expect.arrayContaining([
          expect.stringContaining('PLATFORM__OAUTH_PROVIDERS: provider 0: issuer_url is required.'),
          'PLATFORM__DATABASE_URL is required when PLATFORM__STORAGE is postgres.',
        ]),
      )
      expect(
        problems.filter((problem) => problem.startsWith('PLATFORM__OAUTH_PROVIDERS: ')),
      ).toHaveLength(4)
      expect(existsSync(path.join(dataDir, 'platform'))).toBe(false)

      // Told of a database while it keeps a file, and of a token too short to be one.
      const more = await problemsOf(() =>
        openPlatformStore(
          told(dataDir, {
            PLATFORM__DATABASE_URL: 'postgres://nobody@nowhere/db',
            PLATFORM__BOOTSTRAP_TOKEN: 'too-short',
          }),
          dataDir,
          { host: '127.0.0.1', port: 3000 },
        ),
      )
      expect(more).toEqual([
        expect.stringContaining('PLATFORM__STORAGE is not postgres'),
        'PLATFORM__BOOTSTRAP_TOKEN is at least 32 characters, or left out.',
      ])
      // Embedded Coworker hosts may boot without static bootstrapToken or OAuth
      // providers because /admin offers one-click bootstrap handoff and local auth.
      const minimalOpening = await openPlatformStore(
        loadConfig({
          COWORKER_PROFILE: 'desktop',
          COWORKER_DATA_DIR: dataDir,
          PLATFORM__ENABLED: 'true',
        }),
        dataDir,
        { host: '127.0.0.1', port: 3000 },
      )
      await minimalOpening.store.close()
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  it('carries the node’s state to a store that has none, once, and keeps the file it was in', async () => {
    const dataDir = tmp()
    try {
      mkdirSync(path.join(dataDir, 'im'))
      const file = path.join(dataDir, 'im', 'im.sqlite')
      const before = new SqliteStorage(file)
      await before.set('rooms:v1:host:space_aaaaaaaa', { room_id: 'space_aaaaaaaa' })
      await before.set('rooms:v1:host:space_bbbbbbbb', { room_id: 'space_bbbbbbbb' })
      await before.set('peers:v1:gone', { stale: true }, Date.now() - 1_000)
      await before.close?.()

      const store = { kv: new MemoryStorage() }
      // A store that has state of its own is left alone, and so is the file.
      await store.kv.set('im:settings', { own: true })
      expect(await carryImState(store, dataDir)).toBe('nothing')
      expect(existsSync(file)).toBe(true)
      expect((await store.kv.entries()).map((entry) => entry.key)).toEqual(['im:settings'])

      await store.kv.clear()
      expect(await carryImState(store, dataDir)).toBe('carried')
      // What had expired is not carried; everything else is, as it was.
      expect((await store.kv.entries()).map((entry) => entry.key).sort()).toEqual([
        'rooms:v1:host:space_aaaaaaaa',
        'rooms:v1:host:space_bbbbbbbb',
      ])
      expect(existsSync(file)).toBe(false)
      expect(readdirSync(path.join(dataDir, 'im'))).toEqual(['im.sqlite.before-postgres'])
      expect(await stateCarriedAway(dataDir)).toBe(true)
      // Again, there is nothing to carry.
      expect(await carryImState(store, dataDir)).toBe('nothing')

      // A start on a file afterwards would begin with nothing: it is refused, and says why.
      const problems = await problemsOf(() =>
        openPlatformStore(told(dataDir), dataDir, { host: '127.0.0.1', port: 3000 }),
      )
      expect(problems).toEqual([
        expect.stringContaining('carried to PostgreSQL on an earlier start'),
      ])
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  // Needs a PostgreSQL to try it on: PLATFORM_TEST_DATABASE_URL=postgres://… pnpm test packages/server/test/platformHost.test.ts
  it.skipIf(!DATABASE)('carries the node’s state to PostgreSQL, once', async () => {
    const dataDir = tmp()
    // A schema made for the run, and dropped with it: nothing else in the database is touched.
    const schema = `coworker_host_test_${process.pid.toString(36)}`
    const said = () =>
      told(dataDir, {
        PLATFORM__STORAGE: 'postgres',
        PLATFORM__DATABASE_URL: DATABASE!,
        PLATFORM__DATABASE_SCHEMA: schema,
      })
    try {
      mkdirSync(path.join(dataDir, 'im'))
      const before = new SqliteStorage(path.join(dataDir, 'im', 'im.sqlite'))
      await before.set('rooms:v1:host:space_cccccccc', { room_id: 'space_cccccccc' })
      await before.close?.()
      const first = await openPlatformStore(said(), dataDir, { host: '127.0.0.1', port: 3000 })
      try {
        expect(first.store.dialect).toBe('postgres')
        expect(await first.store.kv.get('rooms:v1:host:space_cccccccc')).toEqual({
          room_id: 'space_cccccccc',
        })
      } finally {
        await first.store.close()
      }
      const kept = path.join(dataDir, 'im', 'im.sqlite.before-postgres')
      expect(existsSync(kept)).toBe(true)

      // On the next start the store has the state, and a file that appeared since is left as it is.
      rmSync(kept)
      const again = new SqliteStorage(path.join(dataDir, 'im', 'im.sqlite'))
      await again.set('rooms:v1:host:space_dddddddd', { room_id: 'space_dddddddd' })
      await again.close?.()
      const second = await openPlatformStore(said(), dataDir, { host: '127.0.0.1', port: 3000 })
      try {
        expect(await second.store.kv.get('rooms:v1:host:space_dddddddd')).toBeUndefined()
        expect(await second.store.kv.get('rooms:v1:host:space_cccccccc')).toEqual({
          room_id: 'space_cccccccc',
        })
      } finally {
        await second.store.db.run(`DROP SCHEMA "${schema}" CASCADE`)
        await second.store.close()
      }
      // The file was not carried, and was not renamed.
      expect(existsSync(path.join(dataDir, 'im', 'im.sqlite'))).toBe(true)
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  describe('on a port of its own', () => {
    let running: Running
    let nick: SignedIn
    const dataDir = tmp()

    beforeAll(async () => {
      running = await start(dataDir, await freePort(), 'Atlas')
    }, 60_000)

    afterAll(async () => {
      await running?.close()
      rmSync(dataDir, { recursive: true, force: true })
    })

    it('answers by path on the console’s port, and leaves everything else to it', async () => {
      const { url } = running
      const health = await fetch(`${url}/platform/health`)
      expect([health.status, await health.json()]).toMatchObject([200, { status: 'ok' }])
      const discovery = (await (
        await fetch(`${url}/.well-known/openid-configuration`)
      ).json()) as Record<string, unknown>
      expect(discovery['issuer']).toBe(url)
      // The client it expects is the platform's pages, under the console's.
      const capabilities = (await api(url, 'GET', '/host/capabilities')).body
      expect(capabilities).toMatchObject({
        capabilities: {
          kind: 'coworker',
          public_webhooks: false,
          oauth_issuer: url,
          external_login: false,
          storage: { dialect: 'sqlite', blob: 'local' },
        },
      })
      // Unknown here is the provider's 404, and not the console's.
      const nowhere = await fetch(`${url}/.well-known/nothing`)
      expect(nowhere.status).toBe(404)
      expect((await fetch(`${url}/api/admin/config`)).status).toBe(200)
      expect(await (await fetch(`${url}/api/admin/config`)).text()).toBe('the console')
      expect(running.asked).toEqual(['/api/admin/config', '/api/admin/config'])
      // A platform route is nobody's without an account: the console's token is not one.
      expect((await api(url, 'GET', '/me')).status).toBe(401)
      expect(running.asked).not.toContain('/platform/v1/me')
    })

    it('sends the client on to the address its files are found from', async () => {
      // A host told where a client was built, as the server is told of the workspace's own.
      const dir = tmp()
      const client = path.join(dir, 'client')
      mkdirSync(client, { recursive: true })
      writeFileSync(path.join(client, 'index.html'), '<!doctype html><div id="platform-ui"></div>')
      const own = await start(path.join(dir, 'data'), await freePort(), 'Atlas', {
        PLATFORM__WEB_DIR: client,
      })
      try {
        expect(own.host.hasWebUi).toBe(true)
        // The page finds its files relative to its own address. Asked for
        // without the slash, it is sent on to the address with it, keeping
        // what it was asked — and by the platform, not by the console.
        const sent = await fetch(`${own.url}/platform-ui?from=link`, { redirect: 'manual' })
        expect([sent.status, sent.headers.get('location'), await sent.text()]).toEqual([
          308,
          '/platform-ui/?from=link',
          '',
        ])
        expect(own.asked).toEqual([])
        const page = await fetch(`${own.url}/platform-ui/?from=link`, {
          headers: { accept: 'text/html' },
        })
        expect(page.status).toBe(200)
        expect(await page.text()).toContain('<div id="platform-ui"></div>')
      } finally {
        await own.close()
        rmSync(dir, { recursive: true, force: true })
      }
    }, 60_000)

    it('is an account of its own — an agent, found under a handle that never changes — and its node’s actor as it always was', () => {
      const { host, im } = running
      expect(host.account).toMatchObject({
        handle: COWORKER_HANDLE,
        display_name: 'Atlas',
        kind: 'agent',
        home_domain: `${im.identity.node_id}.local`,
      })
      // `im-proto` names the CoWorker `main` on its own node; the platform knows that name as the account's.
      expect(im.actors()).toEqual(['main'])
    })

    it('signs a person in, who is an actor of the node too, and opens a Space the node hosts', async () => {
      const { url, host, im } = running
      nick = await openAccount(
        url,
        { handle: 'nick', display_name: 'Nick', kind: 'human', token: TOKEN },
        WEB,
      )
      const me = await whoIs(url, nick.access_token)
      expect(me.body['account']).toMatchObject({ kind: 'human', handle: 'nick' })

      const made = await api(url, 'POST', '/spaces', {
        token: nick.access_token,
        body: { name: 'Made by Nick' },
      })
      expect(made.status).toBe(201)
      const spaceId = String((made.body['space'] as Record<string, unknown>)['space_id'])
      // Whoever acts for an account is read again first: she is an actor of the node by now.
      expect(im.actors()).toEqual(['main', nick.account_id])
      // One database: the Space the platform opened is the node's own.
      expect(im.rooms.hostedRoom(spaceId)).toMatchObject({ room_id: spaceId, kind: 'space' })

      // A Space the CoWorker opened itself is read under its account, as any member is.
      const own = await im.rooms.create({
        kind: 'space',
        name: 'The CoWorker’s own',
        actor: 'main',
      })
      const snapshot = await host.spaces.spaces.space(own.room_id)
      expect(snapshot).toMatchObject({
        owner_member_id: `${host.account.account_id}@${im.identity.node_id}`,
        members: [{ actor: host.account.account_id, role: expect.any(String) }],
      })
      expect((await host.spaces.listSpaces()).map((space) => space.space_id).sort()).toEqual(
        [own.room_id, spaceId].sort(),
      )
    })

    it('shows a chat of a Space as the node keeps it, and whoever is in the Space says in it as the node knows them', async () => {
      const { url, host, im } = running
      const nodeId = im.identity.node_id
      const made = await api(url, 'POST', '/spaces', {
        token: nick.access_token,
        body: { name: 'Chats' },
      })
      const spaceId = String((made.body['space'] as Record<string, unknown>)['space_id'])
      // The CoWorker is in it, as any other member.
      const asked = await im.rooms.issueInvite({
        room_id: spaceId,
        host_node_id: nodeId,
        actor: nick.account_id,
        target_node_id: nodeId,
        target_actor: 'main',
      })
      await im.rooms.respondInvite(String(asked.invite_id), 'main', 'accept')
      // A chat of the Space, as a node's own client opens one: named among the Space's children, then hosted.
      const child = await im.rooms.action({
        room_id: spaceId,
        host_node_id: nodeId,
        actor: nick.account_id,
        action: 'space.room.create',
        params: { kind: 'group', name: 'general', room_id: 'general', host_node_id: nodeId },
      })
      expect(child.status).toBe('accepted')
      const general = await im.rooms.create({
        kind: 'group',
        name: 'general',
        room_id: 'general',
        actor: nick.account_id,
        parent_space: { room_id: spaceId, host_node_id: nodeId },
      })
      const roomId = general.room_id
      const uri = `obj:im:${spaceId}:${roomId}`
      // Said in the chat as any message of the node is, before anybody asks the platform.
      await im.rooms.post({
        host_node_id: nodeId,
        room_id: roomId,
        speaker_actor: nick.account_id,
        speaker_name: 'Nick',
        content: 'Morning.',
      })

      const shown = await api(url, 'POST', '/actions', {
        token: nick.access_token,
        body: { action: 'im.messages', target: uri },
      })
      expect(shown.status).toBe(200)
      expect(shown.body['result']).toMatchObject({
        uri,
        room: { kind: 'group', name: 'general', host_node_id: nodeId },
        latest_seq: 1,
        messages: [{ seq: 1, text: 'Morning.', actor_id: nick.account_id }],
      })

      // The person says something through the platform, as the node knows them.
      const said = await api(url, 'POST', '/actions', {
        token: nick.access_token,
        body: { action: 'im.send', target: uri, input: { text: 'Afternoon.' } },
      })
      expect(said.status).toBe(200)
      expect((said.body['result'] as Record<string, unknown>)['message']).toMatchObject({
        seq: 2,
        text: 'Afternoon.',
      })

      // …and the CoWorker as well, from inside this process: as `main`, which is how the node names it.
      const mine = await host.platform.actions.run(host.platform.scope, actorOf(host.account), {
        target: uri,
        action: 'im.send',
        input: { text: 'Here.' },
      })
      expect(mine).toMatchObject({ message: { seq: 3, text: 'Here.' } })
      const kept = im.rooms.peek(roomId, nodeId, nick.account_id)?.messages
      expect(kept?.map(({ seq, speaker_actor, content }) => [seq, speaker_actor, content])).toEqual(
        [
          [1, nick.account_id, 'Morning.'],
          [2, nick.account_id, 'Afternoon.'],
          [3, 'main', 'Here.'],
        ],
      )
      // Read again, each message is the account's that said it; `main` is the CoWorker's own.
      const again = await api(url, 'POST', '/actions', {
        token: nick.access_token,
        body: { action: 'im.messages', target: uri, input: { since_seq: 1 } },
      })
      expect(
        (
          (again.body['result'] as Record<string, unknown>)['messages'] as {
            seq: number
            actor_id: string
          }[]
        ).map(({ seq, actor_id }) => [seq, actor_id]),
      ).toEqual([
        [2, nick.account_id],
        [3, host.account.account_id],
      ])
    })

    it('takes the two channels under /ws for itself, and leaves the console the rest', async () => {
      const { url, hub } = running
      // Both handshakes are answered — by the platform's channels, which ask for an account's token on their own.
      const collab = await socketTo(url, COLLAB_PATH)
      expect([collab.opened, collab.closed]).toEqual([true, false])
      const events = await socketTo(url, EVENTS_PATH)
      expect([events.opened, events.closed]).toEqual([true, false])
      // The console's hub was told those two paths are not its own.
      expect(hub.hasLiveConnection('collab')).toBe(false)
      expect(hub.hasLiveConnection('events')).toBe(false)
      // Its own paths are answered as they always were.
      const own = await socketTo(url, '/ws/default')
      expect([own.opened, own.closed]).toEqual([true, false])
      expect(hub.hasLiveConnection('default')).toBe(true)
    })

    it('is the same account under a new name, and the same Spaces after a restart', async () => {
      const { host, im, url } = running
      const accountId = host.account.account_id
      const before = (await host.spaces.listSpaces()).map((space) => space.space_id).sort()
      const port = Number(new URL(url).port)
      await running.close()
      running = await start(dataDir, port, 'Atlas Two')
      expect(running.host.account).toMatchObject({
        account_id: accountId,
        handle: COWORKER_HANDLE,
        display_name: 'Atlas Two',
      })
      expect(running.im.identity.node_id).toBe(im.identity.node_id)
      expect(
        (await running.host.spaces.listSpaces()).map((space) => space.space_id).sort(),
      ).toEqual(before)
      expect(running.im.actors()).toContain(nick.account_id)
    }, 60_000)
  })

  describe('inside the server', () => {
    it('gives the CoWorker its own way in: its account’s notices in its tray, and the platform as addresses of `communicate`', async () => {
      const dataDir = tmp()
      try {
        const booted = await createRuntimeFromConfig(told(dataDir))
        try {
          const platform = booted.platform as CoworkerPlatformHost
          const { im, runtime, mailbox, attentionControl } = booted
          const nodeId = im.identity.node_id
          const own = platform.account.account_id
          // The static prompt speaks of the platform, because this CoWorker has one. It is
          // looked for by what it says and not by its key alone: a missing entry is
          // answered with the key, which would then be found wherever it was looked for.
          const platformChannel = tr('prompt.channel.platform')
          expect(platformChannel).toContain('obj:doc:')
          expect(runtime.systemPromptBuilder?.build()).toContain(platformChannel)
          // No policy is set for the platform's channels: its notices wait in the tray by themselves.

          let call = 0
          const tool = (name: string, args: Record<string, unknown>) =>
            runtime.tools.invoke(`call-${++call}`, name, args)
          const ask = (participant_id: string, extra?: Record<string, unknown>) =>
            tool('communicate', { participant_id, ...(extra ? { extra } : {}) })
          const run = (
            actor: ReturnType<typeof actorOf>,
            target: string,
            action: string,
            input?: Record<string, unknown>,
          ) =>
            platform.platform.actions.run(platform.platform.scope, actor, {
              target,
              action,
              ...(input ? { input } : {}),
            })

          // A Space the CoWorker itself opened on its node is only a chat until it turns the rest on —
          // as a person who owns a Space does, and by the same act.
          const mine = await im.rooms.create({
            kind: 'space',
            name: 'The CoWorker’s own',
            actor: 'main',
          })
          const chatOnly = await ask(`space:${mine.room_id}`, {
            action: 'space.doc.create',
            input: { title: 'Too soon' },
          })
          expect([chatOnly.is_error, chatOnly.content]).toMatchObject([
            false,
            expect.stringContaining(
              tr('platform.receipt.not_enabled', { uri: `space:${mine.room_id}` }),
            ),
          ])
          const turned = await ask(`space:${mine.room_id}`, { action: 'space.enable_platform' })
          expect([turned.is_error, turned.content]).toMatchObject([
            false,
            expect.stringContaining('space.enable_platform'),
          ])
          const made = await ask(`space:${mine.room_id}`, {
            action: 'space.doc.create',
            input: { title: 'Notes of my own', markdown: 'First notes.' },
          })
          expect([made.is_error, made.content]).toMatchObject([
            false,
            expect.stringContaining('space.doc.create'),
          ])

          // A person of this server opens a Space and has the CoWorker in it, as any other member.
          const nick = await platform.platform.accounts.localAccount({
            im_node_id: nodeId,
            handle: 'nick',
            display_name: 'Nick',
            kind: 'human',
          })
          const nickActor = actorOf(nick)
          await platform.spaces.refresh()
          const space = await platform.spaces.openSpace(nickActor, {
            name: 'Shared with the CoWorker',
          })
          const invited = await im.rooms.issueInvite({
            room_id: space.space_id,
            host_node_id: nodeId,
            actor: nick.account_id,
            target_node_id: nodeId,
            target_actor: 'main',
          })
          expect(invited.status).toBe('accepted')
          await im.rooms.respondInvite(String(invited.invite_id), 'main', 'accept')
          // Its platform is Nick's to turn on: the CoWorker is in it, and does not govern it.
          const notTheirs = await ask(`space:${space.space_id}`, {
            action: 'space.enable_platform',
          })
          expect([notTheirs.is_error, notTheirs.content]).toMatchObject([
            false,
            expect.stringContaining('[error=permission_denied]'),
          ])
          await run(nickActor, `space:${space.space_id}`, 'space.enable_platform')
          expect((await coworkerSpaces(platform)).map(({ space_id }) => space_id).sort()).toEqual(
            [mine.room_id, space.space_id].sort(),
          )

          // She gives the CoWorker a work item.
          const project = (await run(nickActor, `space:${space.space_id}`, 'space.project.create', {
            project_key: 'CORE',
            name: 'Core',
          })) as { project_id: string }
          const item = (await run(
            nickActor,
            `project:${space.space_id}:${project.project_id}`,
            'work.create',
            { title: 'Write the release notes', assignee_ids: [own] },
          )) as { item_id: string; item_key: string; uri: string }

          // The notice reaches the tray and waits there, though nothing asked that its channel be quiet:
          // it is not put before the main line, and is read only when the main line reads it.
          const channel = `platform:${space.space_id}`
          await until(() => mailbox.listMessages(channel).length === 1)
          expect(mailbox.listMessages(channel)[0]?.content).toContain(item.item_key)
          expect(
            attentionControl.listUnread('main').find((summary) => summary.channel_key === channel),
          ).toMatchObject({ channel_key: channel, unread_count: 1 })
          expect(await platform.platform.kernel.inbox.unreadCount(own)).toMatchObject({ total: 1 })

          // The platform, as addresses of `communicate`.
          const listed = await tool('list_connections', {})
          expect([listed.is_error, listed.content]).toMatchObject([
            false,
            expect.stringContaining(`space:${space.space_id}`),
          ])
          expect(listed.content).toContain('Shared with the CoWorker')

          const help = await ask(`space:${space.space_id}`, { action: 'help' })
          expect(help.is_error).toBe(false)
          expect(help.content).toContain('space.doc.create')
          // A Space's governance is not the platform's to answer.
          expect(help.content).toContain(tr('platform.help.im_actions'))

          const read = await ask(item.uri)
          expect([read.is_error, read.content]).toMatchObject([
            false,
            expect.stringContaining('Write the release notes'),
          ])
          expect(read.content).toContain(tr('platform.projection_intro.work'))
          // The notes are said once per context.
          expect((await ask(item.uri)).content).not.toContain(tr('platform.projection_intro.work'))

          const changed = await ask(item.uri, {
            action: 'work.update',
            input: { priority: 'p0' },
          })
          // One line saying what was done, and nothing else.
          expect(changed.is_error).toBe(false)
          expect(changed.content).toBe(
            tr('platform.receipt.work_saved', {
              verb: tr('platform.receipt.work_verb_updated'),
              item_key: item.item_key,
              uri: item.uri,
              status: 'backlog',
              version: '2',
            }),
          )
          const after = await platform.platform.kernel.repos.works.byKey(
            space.space_id,
            item.item_key,
          )
          expect([after?.priority, after?.version]).toEqual(['p0', 2])

          // A refusal is an answer and not a failure of the tool: what was wrong with it is said.
          const refused = await ask(item.uri, {
            action: 'work.transition',
            input: { status: 'not_a_status' },
          })
          expect([refused.is_error, refused.content]).toMatchObject([
            false,
            expect.stringContaining('[error=invalid_params]'),
          ])
          // What may be done is asked of the address itself, and only what may be is listed.
          const before = (await run(nickActor, item.uri, 'help')) as { actions: { name: string }[] }
          const here = (await ask(item.uri, { action: 'help' })).content ?? ''
          for (const { name } of before.actions) expect(here).toContain(name)
          expect(here).not.toContain('proposal.approve')

          // A Space's governance is still the IM network's, at the same address.
          const governed = await ask(`space:${space.space_id}`, { action: 'space.info' })
          expect(governed.is_error).toBe(false)

          // One tray, read from two sides: `read_unread` is the way in, and it clears the platform's red dot.
          const said = await attentionControl.handle('main', {
            participant_id: 'attention:control',
            message: '',
            extra: { action: 'read_unread', channel_key: channel },
          })
          expect(said).toContain(item.item_key)
          expect(said).not.toContain(tr('attention.control.read_sync_failed', { channel }))
          expect(await platform.platform.kernel.inbox.unreadCount(own)).toMatchObject({ total: 0 })
          // The platform's channels are empty; the IM network's own notices are its own.
          expect(
            attentionControl
              .listUnread('main')
              .filter(
                (summary) =>
                  summary.unread_count > 0 && summary.channel_key.startsWith('platform:'),
              ),
          ).toEqual([])
        } finally {
          await booted.close()
        }
      } finally {
        rmSync(dataDir, { recursive: true, force: true })
      }
    }, 180_000)
    it('is not there when it is off, and nothing of the node’s changes', async () => {
      const dataDir = tmp()
      try {
        const booted = await createRuntimeFromConfig(
          loadConfig({ COWORKER_PROFILE: 'desktop', COWORKER_DATA_DIR: dataDir }),
        )
        try {
          expect(booted.platform).toBeUndefined()
          expect(existsSync(path.join(dataDir, 'platform'))).toBe(false)
          expect(existsSync(path.join(dataDir, 'im', 'im.sqlite'))).toBe(true)
          // Nothing speaks of a platform the CoWorker does not have — not of any address of one,
          // and not in a refusal, which says the address it was asked for and nothing more.
          expect(booted.runtime.systemPromptBuilder?.build()).not.toContain('obj:drive:')
          // A platform object is nobody's address here: `communicate` refuses it as it refuses any other.
          const nowhere = await booted.runtime.tools.invoke('call', 'communicate', {
            participant_id: 'obj:doc:spc_1:doc_1',
            message: 'hello',
          })
          expect(nowhere.is_error).toBe(true)
          expect(nowhere.content).not.toContain('obj:drive:')
        } finally {
          await booted.close()
        }
      } finally {
        rmSync(dataDir, { recursive: true, force: true })
      }
    }, 120_000)

    it('is opened with the server, keeps everything the node keeps in the file it always kept, and closes with it', async () => {
      const dataDir = tmp()
      try {
        let own: { room_id: string }
        const booted = await createRuntimeFromConfig(told(dataDir))
        try {
          const platform = booted.platform as CoworkerPlatformHost
          expect(platform).toBeDefined()
          expect(platform.account).toMatchObject({ handle: COWORKER_HANDLE, kind: 'agent' })
          // No account but its own: the node knows the CoWorker as it always has, and that is not another name.
          expect(booted.im.actors()).toEqual(['main'])
          own = await booted.im.rooms.create({
            kind: 'space',
            name: 'Kept by the node itself',
            actor: 'main',
          })
          expect((await platform.spaces.listSpaces()).map((space) => space.space_id)).toContain(
            own.room_id,
          )
        } finally {
          await booted.close()
        }
        // One file holds both — the platform's tables, and the Space the node made — so turning the platform on moved nothing.
        const file = readFileSync(path.join(dataDir, 'im', 'im.sqlite'))
        expect(file.includes(Buffer.from('space_platform_configs'))).toBe(true)
        const kept = new SqliteStorage(path.join(dataDir, 'im', 'im.sqlite'))
        try {
          expect(await kept.get(`rooms:v1:host:${own.room_id}`)).toMatchObject({
            room_id: own.room_id,
            kind: 'space',
          })
        } finally {
          await kept.close?.()
        }
        // Closed, the file is a plain one again, and opens with the platform off: the Space is still the node's.
        const again = await createRuntimeFromConfig(
          loadConfig({ COWORKER_PROFILE: 'desktop', COWORKER_DATA_DIR: dataDir }),
        )
        try {
          expect(again.platform).toBeUndefined()
          expect(again.im.actors()).toEqual(['main'])
          expect(again.im.rooms.hostedRoom(own.room_id)).toMatchObject({ kind: 'space' })
        } finally {
          await again.close()
        }
      } finally {
        rmSync(dataDir, { recursive: true, force: true })
      }
    }, 180_000)
  })
})
