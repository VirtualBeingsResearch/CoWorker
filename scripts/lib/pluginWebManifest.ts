/**
 * Manifest version helpers shared by `check_version.ts` and `bump_version.ts`
 * for the browser plugin entries (`plugins/<slug>/src/web/index.tsx`).
 *
 * The manifest stays a static ESM object literal so the plugin build, Vite HMR,
 * Vitest, and the browser host all read the same literal without build-time
 * code generation.
 */

function manifestBlockRange(source: string): { start: number; end: number } | null {
  const open = /\bmanifest\s*:\s*\{/.exec(source)
  if (!open) return null
  const start = open.index + open[0].length - 1
  let depth = 0
  let quote: string | null = null
  for (let index = start; index < source.length; index += 1) {
    const char = source[index]
    if (quote !== null) {
      if (char === '\\') {
        index += 1
        continue
      }
      if (char === quote) quote = null
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      continue
    }
    if (char === '/' && source[index + 1] === '/') {
      const newline = source.indexOf('\n', index)
      if (newline === -1) break
      index = newline
      continue
    }
    if (char === '/' && source[index + 1] === '*') {
      const close = source.indexOf('*/', index + 2)
      if (close === -1) return null
      index = close + 1
      continue
    }
    if (char === '{') depth += 1
    else if (char === '}') {
      depth -= 1
      if (depth === 0) return { start, end: index + 1 }
    }
  }
  return null
}

/** Reads the static `manifest.version` literal from a browser plugin entry. */
export function extractPluginWebManifestVersion(source: string): string | null {
  const block = manifestBlockRange(source)
  if (!block) return null
  const body = source.slice(block.start, block.end)
  const match = /\bversion\s*:\s*(['"])([^'"]+)\1/.exec(body)
  return match?.[2] ?? null
}

/** Replaces the static `manifest.version` literal, throwing when it is missing. */
export function replacePluginWebManifestVersion(source: string, version: string): string {
  const block = manifestBlockRange(source)
  if (!block) throw new Error('no manifest block matched')
  const body = source.slice(block.start, block.end)
  const pattern = /(\bversion\s*:\s*)(['"])([^'"]+)\2/
  if (!pattern.test(body)) throw new Error('no manifest.version field matched')
  const nextBody = body.replace(pattern, (_match, prefix: string, quote: string) => {
    return `${prefix}${quote}${version}${quote}`
  })
  return source.slice(0, block.start) + nextBody + source.slice(block.end)
}
