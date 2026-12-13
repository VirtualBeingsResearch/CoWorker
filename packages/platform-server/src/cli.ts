#!/usr/bin/env node
/**
 * The command that starts the platform server: `platform-server`.
 *
 * It is told everything by the environment (see `config.ts`), so that a
 * container has nothing to pass on a command line. What it prints is where it
 * listens, or why it did not start.
 */
import { createRequire } from 'node:module'
import { flushLogging, getLogger } from '@coworker/core'
import { ConfigError } from './config.js'
import { startPlatformServerWithSetup, type ManagedPlatformServer } from './setup.js'

const log = getLogger('platform-server')

const USAGE = `Usage: platform-server

Starts the collaboration platform on one port. Everything is set by the environment:

  PLATFORM_PUBLIC_URL        required   the http(s):// address this host is reached at
  PLATFORM_SEALING_SECRET    required   at least 32 bytes; the same on every start
  PLATFORM_LISTEN                       <host>:<port> (default 127.0.0.1:3000)
  PLATFORM_DATA_DIR                     where the im-proto identity is kept (default ./data)
  PLATFORM_DATABASE_URL                 postgres://… ; without it a SQLite file in the data directory
  PLATFORM_BLOB_DRIVER                  local (default) or s3, with PLATFORM_S3_*
  PLATFORM_HOST_DOMAIN                  the domain accounts are named by (default: the host of the public address)
  PLATFORM_SIGNUP                       closed (default) or open: whether an outside login opens an account
  PLATFORM_BOOTSTRAP_TOKEN              at least 32 characters; opens the first account on a host that has none
  PLATFORM_OAUTH_PROVIDERS              a JSON list of outside login providers
  PLATFORM_OUTBOUND_ALLOWED_HOSTS       providers placed in a private network, by host name
  PLATFORM_OUTBOUND_CA_FILE             the certificate authority a private provider's certificate is signed with
  PLATFORM_WEB_DIR                      the built single-page client
`

const said = (text: string): void => void process.stdout.write(text)
const has = (asked: readonly string[], option: string): boolean =>
  asked.some((argument) => argument === `--${option}` || argument === `-${option[0]}`)

async function main(): Promise<void> {
  const asked = process.argv.slice(2)
  if (has(asked, 'help')) return said(USAGE)
  if (has(asked, 'version'))
    return said(`${createRequire(import.meta.url)('../package.json')['version'] as string}\n`)
  if (asked.some((argument) => argument.startsWith('-')))
    return said(`Nothing is set on the command line. Set the environment instead.\n\n${USAGE}`)

  let server: ManagedPlatformServer
  try {
    server = await startPlatformServerWithSetup(process.env)
  } catch (error) {
    if (error instanceof ConfigError) process.stderr.write(`${error.message}\n`)
    else log.error('The platform server did not start', error)
    await flushLogging()
    process.exitCode = 1
    return
  }
  const running = server
  let stopping: Promise<void> | undefined
  // A second signal changes nothing: the first is being answered.
  const stop = (signal: string): void => {
    stopping ??= running
      .close()
      .then(async () => {
        log.info('The platform host stopped', undefined, { signal })
        await flushLogging()
      })
      .catch(async (error: unknown) => {
        log.error('The platform host did not stop cleanly', error)
        await flushLogging()
        process.exitCode = 1
      })
  }
  process.on('SIGINT', () => stop('SIGINT'))
  process.on('SIGTERM', () => stop('SIGTERM'))
}

main().catch(async (error: unknown) => {
  log.error('The platform server exited with an error', error)
  await flushLogging()
  process.exitCode = 1
})
