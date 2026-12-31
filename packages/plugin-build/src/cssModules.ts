import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import type { Plugin } from 'esbuild'
import postcss, { type AtRule, type ChildNode, type Container, type Rule } from 'postcss'

/**
 * Generates deterministic scoped class names identical to `apps/web/vite.config.ts`
 * so Windows (CRLF) and Linux/macOS (LF) builds produce byte-identical outputs.
 */
export function generateScopedClassName(
  name: string,
  filename: string,
  css: string,
  hashRoot: string,
): string {
  const normalized = css.replace(/\r\n?/g, '\n')
  const index = normalized.indexOf(`.${name}`)
  const lineNumber = index === -1 ? 1 : normalized.slice(0, index).split('\n').length
  const relative = path.relative(hashRoot, filename).split(path.sep).join('/')
  const hash = createHash('sha256')
    .update(`${relative}\0${normalized}`)
    .digest('base64url')
    .replace(/[^a-zA-Z0-9]/g, '')
    .slice(0, 6)
  return `_${name}_${hash}_${lineNumber}`
}

function isInsideKeyframes(node: Rule): boolean {
  let parent: Container<ChildNode> | undefined = node.parent
  while (parent) {
    if (parent.type === 'atrule' && /keyframes$/i.test((parent as AtRule).name)) {
      return true
    }
    parent = parent.parent as Container<ChildNode> | undefined
  }
  return false
}

/**
 * Rewrites a selector list for CSS Modules, scoping local `.class` identifiers
 * while preserving `:global(...)`, `:global`, `:local(...)`, `:local`, strings,
 * and attribute selectors. Properly matches nested parens inside `:is(...)` / `:not(...)`.
 */
function scopeSelector(selector: string, scopeClass: (className: string) => string): string {
  let result = ''
  let i = 0
  let mode: 'local' | 'global' = 'local'
  const stack: Array<{ prevMode: 'local' | 'global'; emitParen: boolean }> = []

  const readIdent = (start: number): string => {
    let end = start
    while (end < selector.length) {
      const ch = selector[end]!
      if (ch === '\\' && end + 1 < selector.length) {
        end += 2
        continue
      }
      if (/[a-zA-Z0-9_-]/.test(ch) || selector.charCodeAt(end) >= 0x80) {
        end += 1
        continue
      }
      break
    }
    return selector.slice(start, end)
  }

  while (i < selector.length) {
    const ch = selector[i]!
    if (ch === '"' || ch === "'") {
      const quote = ch
      let end = i + 1
      while (end < selector.length) {
        if (selector[end] === '\\') {
          end += 2
          continue
        }
        if (selector[end] === quote) {
          end += 1
          break
        }
        end += 1
      }
      result += selector.slice(i, end)
      i = end
      continue
    }
    if (ch === '[') {
      let end = i + 1
      while (end < selector.length && selector[end] !== ']') {
        if (selector[end] === '"' || selector[end] === "'") {
          const quote = selector[end]!
          end += 1
          while (end < selector.length) {
            if (selector[end] === '\\') {
              end += 2
              continue
            }
            if (selector[end] === quote) {
              end += 1
              break
            }
            end += 1
          }
          continue
        }
        end += 1
      }
      if (end < selector.length) end += 1
      result += selector.slice(i, end)
      i = end
      continue
    }
    if (ch === ':') {
      if (selector.startsWith(':global(', i)) {
        stack.push({ prevMode: mode, emitParen: false })
        mode = 'global'
        i += ':global('.length
        continue
      }
      if (selector.startsWith(':local(', i)) {
        stack.push({ prevMode: mode, emitParen: false })
        mode = 'local'
        i += ':local('.length
        continue
      }
      if (/^:global(?![a-zA-Z0-9_-])/.test(selector.slice(i))) {
        mode = 'global'
        i += ':global'.length
        if (selector[i] === ' ') i += 1
        continue
      }
      if (/^:local(?![a-zA-Z0-9_-])/.test(selector.slice(i))) {
        mode = 'local'
        i += ':local'.length
        if (selector[i] === ' ') i += 1
        continue
      }
    }
    if (ch === '(') {
      stack.push({ prevMode: mode, emitParen: true })
      result += ch
      i += 1
      continue
    }
    if (ch === ')' && stack.length > 0) {
      const frame = stack.pop()!
      mode = frame.prevMode
      if (frame.emitParen) result += ch
      i += 1
      continue
    }
    if (ch === ',' && stack.length === 0) {
      mode = 'local'
      result += ch
      i += 1
      continue
    }
    if (ch === '.') {
      const name = readIdent(i + 1)
      if (name.length > 0 && mode === 'local') {
        result += `.${scopeClass(name)}`
        i += 1 + name.length
        continue
      }
      result += `.${name}`
      i += 1 + name.length
      continue
    }
    result += ch
    i += 1
  }
  return result
}

export function transformCssModule(
  css: string,
  filename: string,
  hashRoot: string,
): { css: string; exports: Record<string, string> } {
  const normalized = css.replace(/\r\n?/g, '\n')
  const root = postcss.parse(normalized, { from: filename })
  const classExports: Record<string, string> = {}
  const keyframesMap = new Map<string, string>()

  const scopeClass = (name: string): string => {
    const existing = classExports[name]
    if (existing) return existing
    const scoped = generateScopedClassName(name, filename, normalized, hashRoot)
    classExports[name] = scoped
    return scoped
  }

  root.walkAtRules(/keyframes$/i, (atRule) => {
    const raw = atRule.params.trim()
    if (!raw || raw.startsWith(':global(')) return
    const scoped = generateScopedClassName(raw, filename, normalized, hashRoot)
    keyframesMap.set(raw, scoped)
    atRule.params = scoped
  })

  root.walkRules((rule) => {
    if (isInsideKeyframes(rule)) return
    rule.selector = scopeSelector(rule.selector, scopeClass)
  })

  if (keyframesMap.size > 0) {
    root.walkDecls((decl) => {
      if (!/^(?:animation|animation-name)$/i.test(decl.prop)) return
      let value = decl.value
      for (const [raw, scoped] of keyframesMap) {
        const escaped = raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        value = value.replace(
          new RegExp(`(?<![a-zA-Z0-9_-])${escaped}(?![a-zA-Z0-9_-])`, 'g'),
          scoped,
        )
      }
      decl.value = value
    })
  }

  return { css: root.toString(), exports: classExports }
}

/**
 * esbuild plugin that compiles `*.module.css` files with deterministic scoped
 * class names. When `collector` is passed, compiled CSS is recorded once per
 * normalized relative path so `buildPluginWeb()` can emit a single deduplicated
 * `index.css` without duplicated chunk stylesheets or absolute path comments.
 */
export function cssModulesPlugin(hashRoot: string, collector?: Map<string, string>): Plugin {
  const compiled = new Map<string, string>()
  return {
    name: 'coworker-css-modules',
    setup(build) {
      build.onResolve({ filter: /^cw-css-raw:/ }, (args) => ({
        path: args.path.slice('cw-css-raw:'.length),
        namespace: 'cw-css-raw',
      }))

      build.onResolve({ filter: /\.module\.css$/ }, (args) => {
        if (args.namespace === 'cw-css-raw') return null
        return {
          path: path.resolve(args.resolveDir, args.path),
          namespace: 'cw-css-module',
        }
      })

      build.onLoad({ filter: /.*/, namespace: 'cw-css-module' }, async (args) => {
        const rawCss = await readFile(args.path, 'utf8')
        const { css, exports } = transformCssModule(rawCss, args.path, hashRoot)
        if (collector) {
          const relKey = path.relative(hashRoot, args.path).split(path.sep).join('/')
          collector.set(relKey, css)
          return {
            contents: `export default ${JSON.stringify(exports)};\n`,
            loader: 'js',
            resolveDir: path.dirname(args.path),
            watchFiles: [args.path],
          }
        }
        compiled.set(args.path, css)
        const virtualCss = `cw-css-raw:${args.path}`
        return {
          contents: `import ${JSON.stringify(virtualCss)};\nexport default ${JSON.stringify(exports)};\n`,
          loader: 'js',
          resolveDir: path.dirname(args.path),
          watchFiles: [args.path],
        }
      })

      build.onLoad({ filter: /.*/, namespace: 'cw-css-raw' }, (args) => {
        const css = compiled.get(args.path) ?? ''
        return {
          contents: css,
          loader: 'css',
          resolveDir: path.dirname(args.path),
          watchFiles: [args.path],
        }
      })
    },
  }
}
