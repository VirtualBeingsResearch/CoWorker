import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig, loadEnv, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import { thirdPartyNoticesPlugin } from '../../scripts/build/third-party-notices.mjs'
import { loadWorkspaceAliases } from '../../scripts/build/workspace-aliases.mjs'
import { SHARED_IMPORT_MAP_SPECIFIERS } from '../../packages/web-contracts/src/sharedModules.ts'

const repoRoot = fileURLToPath(new URL('../..', import.meta.url))
const webRoot = fileURLToPath(new URL('.', import.meta.url))
const webRequire = createRequire(path.join(webRoot, 'package.json'))

const CJS_REACT_SHIMS = new Set<string>([
  'react',
  'react-dom',
  'react-dom/client',
  'react/jsx-runtime',
])

const IDENTIFIER_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/

const ESM_SHIM_FILE_BY_SPECIFIER: Record<string, string> = {
  '@coworker/web-contracts': 'coworker-web-contracts.ts',
  '@coworker/ui/primitives': 'coworker-ui-primitives.ts',
  '@coworker/ui/patterns': 'coworker-ui-patterns.ts',
  '@coworker/ui/icons': 'coworker-ui-icons.ts',
  '@coworker/ui/portal': 'coworker-ui-portal.ts',
  '@coworker/ui/keyboard-composition': 'coworker-ui-keyboard-composition.ts',
  '@coworker/ui/input-modality': 'coworker-ui-input-modality.ts',
  '@coworker/ui/i18n': 'coworker-ui-i18n.ts',
}

function shimEntryKey(specifier: string): string {
  return `shared-${specifier.replace(/^@/, '').replace(/[^a-zA-Z0-9]+/g, '-')}`
}

function buildCjsShimSource(specifier: string): string {
  const mod = webRequire(specifier) as Record<string, unknown>
  const keys = Object.keys(mod)
    .filter((key) => key !== 'default' && key !== '__esModule' && IDENTIFIER_RE.test(key))
    .sort()
  const lines = [`import __cjs from ${JSON.stringify(specifier)};`]
  for (const key of keys) {
    lines.push(`export const ${key} = __cjs.${key};`)
  }
  lines.push('export default __cjs;')
  return `${lines.join('\n')}\n`
}

function coworkerImportMapPlugin(): Plugin {
  const shimEntries = new Map<string, { specifier: string; inputId: string; isCjs: boolean }>()
  for (const specifier of SHARED_IMPORT_MAP_SPECIFIERS) {
    const isCjs = CJS_REACT_SHIMS.has(specifier)
    const inputId = isCjs
      ? `virtual:cw-shared/${encodeURIComponent(specifier)}`
      : path.join(webRoot, 'src', 'runtime', 'shared-shims', ESM_SHIM_FILE_BY_SPECIFIER[specifier]!)
    shimEntries.set(shimEntryKey(specifier), { specifier, inputId, isCjs })
  }

  let isBuild = false
  const prodImports: Record<string, string> = {}
  const prodCssAssets = new Set<string>()

  return {
    name: 'coworker-import-map',
    config(_config, env) {
      isBuild = env.command === 'build'
      if (!isBuild) return undefined
      const input: Record<string, string> = {
        index: path.join(webRoot, 'index.html'),
      }
      for (const [key, entry] of shimEntries) {
        input[key] = entry.inputId
      }
      return {
        build: {
          rollupOptions: {
            input,
            preserveEntrySignatures: 'strict',
          },
        },
      }
    },
    resolveId(id) {
      if (id.startsWith('virtual:cw-shared/')) {
        return `\0${id}`
      }
      return null
    },
    load(id) {
      if (!id.startsWith('\0virtual:cw-shared/')) return null
      const specifier = decodeURIComponent(id.slice('\0virtual:cw-shared/'.length))
      if (!CJS_REACT_SHIMS.has(specifier)) return null
      return buildCjsShimSource(specifier)
    },
    configureServer(server) {
      // Dev-mode proxy module for built-in workspace plugin sources so
      // `import('/__cw_dev_plugins/<slug>')` runs through Vite with full HMR.
      server.middlewares.use('/__cw_dev_plugins/', (req, res, next) => {
        const rawSlug = (req.url ?? '').split('?')[0]?.replace(/^\/+/, '') ?? ''
        if (!rawSlug) {
          next()
          return
        }
        let slug: string
        try {
          slug = decodeURIComponent(rawSlug)
        } catch {
          res.statusCode = 400
          res.end('Invalid dev plugin slug encoding')
          return
        }
        if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(slug)) {
          res.statusCode = 404
          res.end(`Invalid dev plugin slug: ${slug}`)
          return
        }
        const entryFile = path.join(repoRoot, 'plugins', slug, 'src', 'web', 'index.tsx')
        if (!existsSync(entryFile)) {
          res.statusCode = 404
          res.end(`Dev plugin entry not found: ${slug}`)
          return
        }
        const fsUrl = `/@fs/${entryFile.split(path.sep).join('/')}`
        res.statusCode = 200
        res.setHeader('content-type', 'application/javascript; charset=utf-8')
        res.end(
          `export * from ${JSON.stringify(fsUrl)};\nexport { default } from ${JSON.stringify(fsUrl)};\n`,
        )
      })
    },
    generateBundle(_options, bundle) {
      if (!isBuild) return
      const seenChunks = new Set<string>()
      const collectCss = (fileName: string) => {
        if (seenChunks.has(fileName)) return
        seenChunks.add(fileName)
        const item = bundle[fileName]
        if (!item || item.type !== 'chunk') return
        const importedCss = item.viteMetadata?.importedCss
        if (importedCss) {
          for (const cssFile of importedCss) prodCssAssets.add(`/${cssFile}`)
        }
        for (const dep of item.imports) {
          collectCss(dep)
        }
      }
      for (const output of Object.values(bundle)) {
        if (output.type !== 'chunk' || !output.isEntry) continue
        const entry = shimEntries.get(output.name)
        if (!entry) continue
        prodImports[entry.specifier] = `/${output.fileName}`
        collectCss(output.fileName)
      }
    },
    transformIndexHtml: {
      order: 'post',
      handler(html) {
        const imports: Record<string, string> = {}
        if (isBuild) {
          for (const specifier of SHARED_IMPORT_MAP_SPECIFIERS) {
            const mapped = prodImports[specifier]
            if (mapped) imports[specifier] = mapped
          }
        } else {
          for (const [, entry] of shimEntries) {
            imports[entry.specifier] = entry.isCjs
              ? `/@id/__x00__${entry.inputId}`
              : `/@fs/${entry.inputId.split(path.sep).join('/')}`
          }
        }

        const importMapTag = `<script type="importmap">${JSON.stringify({ imports })}</script>`
        const extraStyles = isBuild
          ? [...prodCssAssets]
              .sort()
              .filter((href) => !html.includes(`href="${href}"`))
              .map((href) => `<link rel="stylesheet" crossorigin href="${href}">`)
              .join('\n    ')
          : ''
        const injection = extraStyles ? `${importMapTag}\n    ${extraStyles}` : importMapTag

        // W3C Import Maps MUST appear before the first `<script type="module">`.
        const moduleScriptIdx = html.search(/<script\b[^>]*type=["']module["']/i)
        if (moduleScriptIdx >= 0) {
          return `${html.slice(0, moduleScriptIdx)}${injection}\n    ${html.slice(moduleScriptIdx)}`
        }
        return html.replace('</head>', `    ${injection}\n  </head>`)
      },
    },
  }
}

function coworkerLogPlugin(): Plugin {
  return {
    name: 'coworker-log',
    configureServer(server) {
      server.middlewares.use('/__coworker_log', (req, res) => {
        if (req.method !== 'POST') {
          res.statusCode = 405
          res.end()
          return
        }
        let body = ''
        req.on('data', (chunk) => {
          body += chunk
        })
        req.on('end', () => {
          try {
            const evt = JSON.parse(body || '{}')
            server.config.logger.info(
              `[coworker-chat:${evt.type || 'info'}] ${evt.time || ''} ${evt.message || ''}`,
            )
          } catch {
            server.config.logger.info(`[coworker-chat:info] ${body}`)
          }
          res.statusCode = 204
          res.end()
        })
      })
    },
  }
}

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '')
  const apiTarget = (env.VITE_API_BASE_URL || 'http://127.0.0.1:8000').replace(/\/$/, '')
  const wsTarget = (env.VITE_WS_BASE_URL || apiTarget.replace(/^http/, 'ws')).replace(/\/$/, '')

  return {
    plugins: [
      react(),
      coworkerImportMapPlugin(),
      coworkerLogPlugin(),
      thirdPartyNoticesPlugin({
        root: webRoot,
        intro:
          'The web application bundles the following packages. Each is under a permissive licence; the build stops if one is not.',
      }),
    ],
    css: {
      modules: {
        // Keep scoped class names identical across Windows (CRLF) and Linux/macOS (LF)
        // checkouts so `packages/server/public/` builds deterministically everywhere.
        generateScopedName(name, filename, css) {
          const normalized = css.replace(/\r\n?/g, '\n')
          const index = normalized.indexOf(`.${name}`)
          const lineNumber = index === -1 ? 1 : normalized.slice(0, index).split('\n').length
          const relative = path.relative(repoRoot, filename).split(path.sep).join('/')
          const hash = createHash('sha256')
            .update(`${relative}\0${normalized}`)
            .digest('base64url')
            .replace(/[^a-zA-Z0-9]/g, '')
            .slice(0, 6)
          return `_${name}_${hash}_${lineNumber}`
        },
      },
    },
    resolve: {
      dedupe: ['react', 'react-dom', '@coworker/ui', '@coworker/web-contracts'],
      alias: loadWorkspaceAliases(repoRoot),
    },
    build: {
      // Ship the management UI inside @coworker/server/public so source and
      // Docker builds expose the same built SPA.
      outDir: '../../packages/server/public',
      emptyOutDir: true,
    },
    server: {
      port: 5173,
      proxy: {
        '/api': {
          target: apiTarget,
          changeOrigin: true,
        },
        '/logs': {
          target: apiTarget,
          changeOrigin: true,
        },
        '/status': {
          target: apiTarget,
          changeOrigin: true,
        },
        '/profile': {
          target: apiTarget,
          changeOrigin: true,
        },
        '/messages': {
          target: apiTarget,
          changeOrigin: true,
        },
        '/sse': {
          target: apiTarget,
          changeOrigin: true,
        },
        '/switch_model': {
          target: apiTarget,
          changeOrigin: true,
        },
        '/app': {
          target: apiTarget,
          changeOrigin: true,
        },
        '/p': {
          target: apiTarget,
          changeOrigin: true,
        },
        '/ws': {
          target: wsTarget,
          ws: true,
          changeOrigin: true,
        },
      },
    },
  }
})
