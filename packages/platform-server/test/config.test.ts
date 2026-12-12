/**
 * What the server is told by its environment: the least it needs, what it
 * refuses to guess, and that everything wrong is said at once.
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ConfigError, DEFAULT_LISTEN, readConfig } from '../src/config.js'

const SECRET = 'a sealing secret that is long enough to seal with'
const TOKEN = 'a bootstrap token that is long enough not to be guessed'
const TOLD = {
  PLATFORM_PUBLIC_URL: 'https://team-a.example',
  PLATFORM_SEALING_SECRET: SECRET,
  PLATFORM_BOOTSTRAP_TOKEN: TOKEN,
}

const dirs: string[] = []
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

/** Reads the configuration, and the problems it refused with. */
async function refused(env: NodeJS.ProcessEnv, cwd?: string): Promise<string[]> {
  try {
    readConfig(env, { cwd })
  } catch (error) {
    if (error instanceof ConfigError) return [...error.problems]
    throw error
  }
  throw new Error('The configuration was accepted')
}

describe('readConfig', () => {
  it('starts from the least it is told, and assumes nothing more', () => {
    const config = readConfig(TOLD, { cwd: '/srv/platform' })
    expect(config).toEqual({
      publicUrl: 'https://team-a.example',
      listen: { host: '127.0.0.1', port: 3000 },
      dataDir: path.resolve('/srv/platform', 'data'),
      store: { kind: 'sqlite', file: path.resolve('/srv/platform', 'data', 'platform.db') },
      blobs: { kind: 'local', dir: path.resolve('/srv/platform', 'data', 'blobs') },
      sealingKey: expect.any(Uint8Array),
      hostDomain: 'team-a.example',
      // Nobody signs up from outside until that is said outright.
      signup: 'closed',
      bootstrapToken: TOKEN,
      providers: [],
      outbound: { allowedHosts: [] },
      limits: {},
      corsOrigins: [],
      webClient: {
        client_id: 'platform-web',
        redirect_uris: ['https://team-a.example/'],
      },
    })
    expect(config.sealingKey).toHaveLength(32)
    expect(Buffer.from(config.sealingKey).includes(SECRET)).toBe(false)
    expect(config.listen.port).toBe(Number(DEFAULT_LISTEN.split(':')[1]))
  })

  it('refuses to start without what cannot be defaulted, and says everything at once', async () => {
    const problems = await refused({ PLATFORM_BLOB_DRIVER: 'bucket' })
    expect(problems).toHaveLength(4)
    for (const said of [
      'PLATFORM_PUBLIC_URL is required',
      'PLATFORM_SEALING_SECRET is required',
      'Nobody could sign in',
      'PLATFORM_BLOB_DRIVER is local or s3',
    ])
      expect(problems.some((problem) => problem.startsWith(said))).toBe(true)
    // A refusal is one message an operator reads once.
    try {
      readConfig({})
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError)
      expect((error as ConfigError).message.split('\n')).toHaveLength(4)
      expect((error as ConfigError).message.split('\n')[1]).toMatch(/^ {2}- /)
    }
  })

  it('reads where it listens', () => {
    const listen = (value: string) => readConfig({ ...TOLD, PLATFORM_LISTEN: value }).listen
    expect(listen('0.0.0.0:8080')).toEqual({ host: '0.0.0.0', port: 8080 })
    expect(listen('[::1]:3000')).toEqual({ host: '[::1]', port: 3000 })
    // Any port at all, for a test or a supervisor that names one after the fact.
    expect(listen('127.0.0.1:0')).toEqual({ host: '127.0.0.1', port: 0 })
  })

  it('refuses an address it cannot listen on, and one it is not reached at', async () => {
    expect(await refused({ ...TOLD, PLATFORM_LISTEN: '3000' })).toEqual([
      expect.stringContaining('PLATFORM_LISTEN is <host>:<port>'),
    ])
    expect(await refused({ ...TOLD, PLATFORM_LISTEN: '127.0.0.1:99999' })).toEqual([
      expect.stringContaining('PLATFORM_LISTEN'),
    ])
    for (const address of ['team-a.example', 'ftp://team-a.example', 'https://a.example/x']) {
      expect(await refused({ ...TOLD, PLATFORM_PUBLIC_URL: address })).toEqual([
        expect.stringContaining('PLATFORM_PUBLIC_URL'),
      ])
    }
    expect(
      await refused({ ...TOLD, PLATFORM_WEB_REDIRECT_URI: 'https://a.example/cb?x=1' }),
    ).toEqual([expect.stringContaining('PLATFORM_WEB_REDIRECT_URI')])
  })

  it('registers exact callback URLs in addition to the local page and keeps CORS origins separate', async () => {
    const config = readConfig({
      ...TOLD,
      PLATFORM_CORS_ORIGINS:
        ' https://team-b.example/, http://localhost:3900, https://team-b.example ',
      PLATFORM_WEB_REDIRECT_URI: 'https://team-b.example/platform-ui/, http://localhost:3900/',
    })
    expect(config.corsOrigins).toEqual(['https://team-b.example', 'http://localhost:3900'])
    expect(config.webClient.redirect_uris).toEqual([
      'https://team-a.example/',
      'https://team-b.example/platform-ui/',
      'http://localhost:3900/',
    ])
    expect(
      await refused({
        ...TOLD,
        PLATFORM_CORS_ORIGINS: '*, https://team-b.example/a',
        PLATFORM_WEB_REDIRECT_URI: 'https://team-b.example/#fragment, http://team-b.example/',
      }),
    ).toEqual([
      expect.stringContaining('PLATFORM_CORS_ORIGINS'),
      expect.stringContaining('PLATFORM_CORS_ORIGINS'),
      expect.stringContaining('PLATFORM_WEB_REDIRECT_URI'),
      expect.stringContaining('PLATFORM_WEB_REDIRECT_URI'),
    ])
  })

  it('keeps everything in PostgreSQL only when given its address', () => {
    const postgres = readConfig({
      ...TOLD,
      PLATFORM_DATABASE_URL: 'postgresql://platform:secret@db:5432/coworker_platform',
    })
    expect(postgres.store).toEqual({
      kind: 'postgres',
      url: 'postgresql://platform:secret@db:5432/coworker_platform',
    })
    // The data directory is still where the im-proto identity is kept.
    expect(postgres.dataDir).toBe(path.resolve(process.cwd(), 'data'))
  })

  it('keeps its tables in a schema of their own when one is named', async () => {
    const postgres = readConfig({
      ...TOLD,
      PLATFORM_DATABASE_URL: 'postgres://platform:secret@db:5432/shared',
      PLATFORM_DATABASE_SCHEMA: 'coworker_platform',
    })
    expect(postgres.store).toEqual({
      kind: 'postgres',
      url: 'postgres://platform:secret@db:5432/shared',
      schema: 'coworker_platform',
    })
    expect(await refused({ ...TOLD, PLATFORM_DATABASE_SCHEMA: 'Coworker Platform' })).toEqual([
      expect.stringContaining('PLATFORM_DATABASE_SCHEMA is a name of lowercase letters'),
    ])
    expect(await refused({ ...TOLD, PLATFORM_DATABASE_SCHEMA: 'platform' })).toEqual([
      expect.stringContaining('PLATFORM_DATABASE_SCHEMA is a name of lowercase letters'),
    ])
  })

  it('refuses a database address that is not PostgreSQL', async () => {
    expect(await refused({ ...TOLD, PLATFORM_DATABASE_URL: 'mysql://db/x' })).toEqual([
      expect.stringContaining('PLATFORM_DATABASE_URL starts with postgres://'),
    ])
  })

  it('keeps files in S3 only with everything that needs, and only with PostgreSQL', async () => {
    const base = { ...TOLD, PLATFORM_BLOB_DRIVER: 's3' }
    // Without the store's own three, each is named.
    const missing = await refused(base)
    expect(missing).toHaveLength(5)
    for (const name of [
      'PLATFORM_S3_ENDPOINT is required',
      'PLATFORM_S3_BUCKET is required',
      'PLATFORM_S3_ACCESS_KEY is required',
      'PLATFORM_S3_SECRET_KEY is required',
      'PLATFORM_BLOB_DRIVER is s3 only with PLATFORM_DATABASE_URL',
    ])
      expect(missing.some((problem) => problem.startsWith(name))).toBe(true)

    const s3 = {
      ...base,
      PLATFORM_DATABASE_URL: 'postgres://platform:secret@db:5432/coworker_platform',
      PLATFORM_S3_ENDPOINT: 'http://minio:9000',
      PLATFORM_S3_BUCKET: 'coworker-platform',
      PLATFORM_S3_ACCESS_KEY: 'key',
      PLATFORM_S3_SECRET_KEY: 'secret',
    }
    expect(readConfig(s3).blobs).toEqual({
      kind: 's3',
      endpoint: 'http://minio:9000',
      bucket: 'coworker-platform',
      accessKeyId: 'key',
      secretAccessKey: 'secret',
      // The bucket is not made, and is named in the path, unless said otherwise.
      create: false,
      forcePathStyle: true,
    })
    expect(
      readConfig({
        ...s3,
        PLATFORM_S3_CREATE_BUCKET: '1',
        PLATFORM_S3_PATH_STYLE: '0',
        PLATFORM_S3_REGION: 'us-east-1',
      }).blobs,
    ).toMatchObject({ create: true, forcePathStyle: false, region: 'us-east-1' })
    // A bucket is a bucket, and a switch is a switch.
    expect(await refused({ ...s3, PLATFORM_S3_BUCKET: 'Not a Bucket' })).toEqual([
      expect.stringContaining('PLATFORM_S3_BUCKET is a bucket name'),
    ])
    expect(await refused({ ...s3, PLATFORM_S3_CREATE_BUCKET: 'maybe' })).toEqual([
      expect.stringContaining('PLATFORM_S3_CREATE_BUCKET is 1 or 0'),
    ])
  })

  it('refuses a secret that is too short to seal with, and a token that could be guessed', async () => {
    expect(await refused({ ...TOLD, PLATFORM_SEALING_SECRET: 'short' })).toEqual([
      expect.stringContaining('PLATFORM_SEALING_SECRET is at least 32 bytes long'),
    ])
    expect(await refused({ ...TOLD, PLATFORM_BOOTSTRAP_TOKEN: 'short' })).toEqual([
      expect.stringContaining('PLATFORM_BOOTSTRAP_TOKEN is at least 32 characters'),
    ])
    // A token is not needed once an outside login can open accounts.
    expect(
      readConfig({
        ...TOLD,
        PLATFORM_BOOTSTRAP_TOKEN: undefined,
        PLATFORM_OAUTH_PROVIDERS: JSON.stringify([PROVIDER]),
      }).bootstrapToken,
    ).toBeUndefined()
  })

  it('names accounts by the host of the address they reach, or by what it is told', async () => {
    expect(readConfig(TOLD).hostDomain).toBe('team-a.example')
    expect(readConfig({ ...TOLD, PLATFORM_HOST_DOMAIN: 'spaces.team-a.example' }).hostDomain).toBe(
      'spaces.team-a.example',
    )
    expect(await refused({ ...TOLD, PLATFORM_HOST_DOMAIN: 'not a domain' })).toEqual([
      'PLATFORM_HOST_DOMAIN is a domain, not "not a domain". It is the host of PLATFORM_PUBLIC_URL when left out.',
    ])
  })

  it('opens sign-ups from outside only when told', async () => {
    expect(readConfig(TOLD).signup).toBe('closed')
    expect(readConfig({ ...TOLD, PLATFORM_SIGNUP: 'open' }).signup).toBe('open')
    expect(await refused({ ...TOLD, PLATFORM_SIGNUP: 'yes' })).toEqual([
      expect.stringContaining('PLATFORM_SIGNUP is open or closed'),
    ])
  })

  it('lists outside login providers, sealing nothing here and keeping their scopes', () => {
    const providers = readConfig({
      ...TOLD,
      PLATFORM_OAUTH_PROVIDERS: JSON.stringify([
        PROVIDER,
        {
          slug: 'gitlab',
          kind: 'gitlab',
          issuer_url: 'https://gitlab.example',
          client_id: 'cid',
          client_secret: 'cs',
          scopes: ['openid', 'read_user'],
        },
      ]),
    }).providers
    expect(providers).toEqual([
      { ...PROVIDER, display_name: 'The company login', scopes: ['openid', 'profile', 'email'] },
      {
        slug: 'gitlab',
        display_name: 'gitlab',
        kind: 'gitlab',
        issuer_url: 'https://gitlab.example',
        client_id: 'cid',
        client_secret: 'cs',
        scopes: ['openid', 'read_user'],
      },
    ])
  })

  it('says which entry of the providers is wrong', async () => {
    const listed = (entries: unknown) =>
      refused({
        ...TOLD,
        PLATFORM_OAUTH_PROVIDERS: typeof entries === 'string' ? entries : JSON.stringify(entries),
      })
    expect(await listed('{not json')).toEqual([
      'PLATFORM_OAUTH_PROVIDERS: The outside login providers are a JSON list.',
    ])
    expect(await listed({ slug: 'x' })).toEqual([
      'PLATFORM_OAUTH_PROVIDERS: The outside login providers are a JSON list.',
    ])
    // One bad entry does not hide another, and each is named by where it is.
    expect(
      await listed([
        { ...PROVIDER, issuer_url: 'http://idp.example.com' },
        { ...PROVIDER, slug: 'Company Login', kind: 'saml' },
      ]),
    ).toEqual([
      'PLATFORM_OAUTH_PROVIDERS: provider 0: issuer_url is an https:// address, not "http://idp.example.com".',
      'PLATFORM_OAUTH_PROVIDERS: provider 1: slug is lowercase letters, digits and dashes, not "Company Login".',
      'PLATFORM_OAUTH_PROVIDERS: provider 1: kind is one of oidc, github, gitlab, feishu, wecom.',
    ])
    expect(await listed([PROVIDER, PROVIDER])).toEqual([
      'PLATFORM_OAUTH_PROVIDERS: provider 1: slug names a provider listed twice, "company-oidc".',
    ])
    expect(await listed([{ ...PROVIDER, scopes: ['profile'] }])).toEqual([
      'PLATFORM_OAUTH_PROVIDERS: provider 0: scopes includes openid, because signing in is what the provider is asked for.',
    ])
    expect(await listed([{ slug: 'x' }, 'text'])).toEqual([
      'PLATFORM_OAUTH_PROVIDERS: provider 0: kind is one of oidc, github, gitlab, feishu, wecom.',
      'PLATFORM_OAUTH_PROVIDERS: provider 0: issuer_url is required.',
      'PLATFORM_OAUTH_PROVIDERS: provider 0: client_id is required.',
      'PLATFORM_OAUTH_PROVIDERS: provider 0: client_secret is required.',
      'PLATFORM_OAUTH_PROVIDERS: provider 1 is an object.',
    ])
    // A provider on this machine may be tried over plain HTTP, and nowhere else may one be.
    expect(
      readConfig({
        ...TOLD,
        PLATFORM_OAUTH_PROVIDERS: JSON.stringify([
          { ...PROVIDER, issuer_url: 'http://127.0.0.1:9000/realms/test' },
        ]),
      }).providers[0]?.issuer_url,
    ).toBe('http://127.0.0.1:9000/realms/test')
  })

  it('reads where a private provider may be reached', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'platform-config-'))
    dirs.push(dir)
    const ca = path.join(dir, 'ca.pem')
    await writeFile(ca, '-----BEGIN CERTIFICATE-----\nnot-really\n-----END CERTIFICATE-----\n')
    await writeFile(path.join(dir, 'other.txt'), 'just text')
    const reached = (file: string) =>
      readConfig({
        ...TOLD,
        PLATFORM_OUTBOUND_ALLOWED_HOSTS: ' idp.corp.example, ,gitlab.corp.example',
        PLATFORM_OUTBOUND_CA_FILE: file,
      })
    expect(reached(ca).outbound).toEqual({
      allowedHosts: ['idp.corp.example', 'gitlab.corp.example'],
      ca: expect.any(Buffer),
    })
    expect(reached(ca).outbound.ca?.toString('utf8')).toContain('BEGIN CERTIFICATE')
    expect(
      await refused({ ...TOLD, PLATFORM_OUTBOUND_CA_FILE: path.join(dir, 'other.txt') }),
    ).toEqual([expect.stringContaining('PLATFORM_OUTBOUND_CA_FILE holds PEM certificates')])
    expect(
      await refused({ ...TOLD, PLATFORM_OUTBOUND_CA_FILE: path.join(dir, 'absent.pem') }),
    ).toEqual([expect.stringContaining('PLATFORM_OUTBOUND_CA_FILE cannot be read')])
  })

  it('reads how large a file may be, and refuses what is not a size', async () => {
    const limits = readConfig({
      ...TOLD,
      PLATFORM_MAX_FILE_BYTES: '1048576',
      PLATFORM_MAX_SPACE_BYTES: '1073741824',
    }).limits
    expect(limits).toEqual({ maxFileBytes: 1_048_576, maxSpaceBytes: 1_073_741_824 })
    expect(await refused({ ...TOLD, PLATFORM_MAX_FILE_BYTES: '10 MB' })).toEqual([
      expect.stringContaining('PLATFORM_MAX_FILE_BYTES is a whole number'),
    ])
  })
})

const PROVIDER = {
  slug: 'company-oidc',
  display_name: 'The company login',
  kind: 'oidc',
  issuer_url: 'https://idp.corp.example/realms/main',
  client_id: 'client-1',
  client_secret: 'secret-1',
}
