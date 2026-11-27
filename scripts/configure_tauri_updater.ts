import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
export const TAURI_CONFIG = path.join(
  ROOT,
  'apps',
  'coworker-desktop',
  'desktop',
  'src-tauri',
  'tauri.conf.json',
)
export const DEFAULT_ENDPOINT =
  'https://coworker.example.com/api/desktop-updates/{{target}}/{{arch}}/{{current_version}}'
export const ENDPOINT_SUFFIX = '/api/desktop-updates/{{target}}/{{arch}}/{{current_version}}'
export const PLACEHOLDER_PUBLIC_KEY = 'REPLACE_WITH_TAURI_UPDATER_PUBLIC_KEY'

export function normalizeEndpoint(rawEndpoint: string): string {
  const endpoint = rawEndpoint.trim()
  let parsed: URL
  try {
    parsed = new URL(endpoint)
  } catch {
    throw new Error('updater endpoint must be an absolute HTTP(S) URL')
  }

  const scheme = parsed.protocol.replace(/:$/, '').toLowerCase()
  if ((scheme !== 'http' && scheme !== 'https') || !parsed.hostname || /\s/.test(parsed.host)) {
    throw new Error('updater endpoint must be an absolute HTTP(S) URL')
  }
  if (parsed.hash) {
    throw new Error('updater endpoint must not include a fragment')
  }

  // Extract raw path without URL-encoding `{{target}}` / `{{arch}}` / `{{current_version}}`
  const afterScheme = endpoint.slice(parsed.protocol.length + 2)
  const pathStartIdx = afterScheme.search(/[/?#]/)
  const rawRest = pathStartIdx >= 0 ? afterScheme.slice(pathStartIdx) : ''
  const queryStart = rawRest.indexOf('?')
  const rawPath = queryStart >= 0 ? rawRest.slice(0, queryStart) : rawRest

  if (
    endpoint.includes('{{target}}') &&
    endpoint.includes('{{arch}}') &&
    endpoint.includes('{{current_version}}')
  ) {
    const trimmedPath = rawPath.replace(/\/+$/, '')
    const querySuffix = parsed.search
    return `${parsed.origin}${trimmedPath}${querySuffix}`
  }

  if (parsed.search) {
    throw new Error('updater base URL must not include a query')
  }

  const markerIdx = rawPath.indexOf('/api/desktop-updates')
  const basePath = (markerIdx >= 0 ? rawPath.slice(0, markerIdx) : rawPath).replace(/\/+$/, '')
  return `${parsed.origin}${basePath}${ENDPOINT_SUFFIX}`
}

export function main(
  env: NodeJS.ProcessEnv = process.env,
  configPath: string = TAURI_CONFIG,
): number {
  const pubkey = (env['TAURI_UPDATER_PUBLIC_KEY'] ?? '').trim()
  const rawEndpoint = (env['TAURI_UPDATER_ENDPOINT'] ?? '').trim()
  if (!pubkey) {
    throw new Error('TAURI_UPDATER_PUBLIC_KEY is required')
  }
  if (!rawEndpoint) {
    throw new Error('TAURI_UPDATER_ENDPOINT is required')
  }
  const endpoint = normalizeEndpoint(rawEndpoint)

  const config = JSON.parse(readFileSync(configPath, 'utf8')) as Record<string, unknown>
  const plugins = (config['plugins'] ??= {}) as Record<string, unknown>
  const updater = (plugins['updater'] ??= {}) as Record<string, unknown>
  updater['pubkey'] = pubkey
  updater['endpoints'] = [endpoint]
  console.log('configured updater pubkey')
  console.log(`configured updater endpoint: ${endpoint}`)
  writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, 'utf8')

  if (pubkey === PLACEHOLDER_PUBLIC_KEY || endpoint === DEFAULT_ENDPOINT) {
    throw new Error('updater config still contains placeholder values')
  }
  return 0
}

const isEntrypoint =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isEntrypoint) {
  try {
    process.exitCode = main()
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err))
    process.exitCode = 1
  }
}
