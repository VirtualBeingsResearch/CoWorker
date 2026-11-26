import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'

/**
 * Parse a `.env` file content into key-value pairs (zero external dependencies).
 * Supports `#` comments, optional `export ` prefix, single/double quoted values,
 * and unquoted JSON arrays/objects (such as `API__CORS_ORIGINS=["http://localhost:8000"]`).
 */
export function parseDotEnv(content: string): Record<string, string> {
  const out: Record<string, string> = {}
  const lines = content.split(/\r?\n/)
  for (const rawLine of lines) {
    const trimmed = rawLine.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const line = trimmed.startsWith('export ') ? trimmed.slice(7).trim() : trimmed
    const eqIdx = line.indexOf('=')
    if (eqIdx <= 0) continue
    const key = line.slice(0, eqIdx).trim()
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue
    let val = line.slice(eqIdx + 1).trim()
    if (val.length >= 2 && val.startsWith('"') && val.endsWith('"')) {
      val = val
        .slice(1, -1)
        .replace(/\\n/g, '\n')
        .replace(/\\r/g, '\r')
        .replace(/\\t/g, '\t')
        .replace(/\\"/g, '"')
        .replace(/\\\\/g, '\\')
    } else if (val.length >= 2 && val.startsWith("'") && val.endsWith("'")) {
      val = val.slice(1, -1)
    } else {
      // Strip inline comment only when preceded by whitespace and not inside JSON array/object
      const isJsonLike =
        (val.startsWith('[') && val.endsWith(']')) || (val.startsWith('{') && val.endsWith('}'))
      if (!isJsonLike) {
        const hashIdx = val.search(/\s+#/)
        if (hashIdx >= 0) val = val.slice(0, hashIdx).trim()
      }
    }
    out[key] = val
  }
  return out
}

/**
 * Load `.env` into `targetEnv`.
 * By default `override` is `true` so `.env` overrides existing OS environment variables
 * (matching Python's `_EnvSettings.settings_customise_sources`: `.env` > OS env).
 * Respects `COWORKER_IGNORE_DOTENV` (`1` / `true` / `yes`, case-insensitive).
 */
export function loadDotEnvFile(
  envFilePath: string = path.resolve(process.cwd(), '.env'),
  targetEnv: NodeJS.ProcessEnv = process.env,
  options: { override?: boolean } = {},
): boolean {
  const ignoreFlag = (targetEnv['COWORKER_IGNORE_DOTENV'] ?? '').trim().toLowerCase()
  if (ignoreFlag === '1' || ignoreFlag === 'true' || ignoreFlag === 'yes') return false
  if (!existsSync(envFilePath)) return false
  const override = options.override ?? true
  try {
    const parsed = parseDotEnv(readFileSync(envFilePath, 'utf8'))
    for (const [k, v] of Object.entries(parsed)) {
      if (override || targetEnv[k] === undefined) {
        targetEnv[k] = v
      }
    }
    return true
  } catch {
    return false
  }
}
