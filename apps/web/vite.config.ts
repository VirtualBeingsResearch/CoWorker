import { defineConfig, loadEnv, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import { fileURLToPath } from 'node:url'
import { readFileSync } from 'node:fs'
import { thirdPartyNoticesPlugin } from '../../scripts/build/third-party-notices.mjs'

const uiManifest = JSON.parse(
  readFileSync(new URL('../../packages/ui/package.json', import.meta.url), 'utf8'),
) as { exports?: Record<string, string | Record<string, string>> }

// Every shared UI subpath is declared once, in `packages/ui/package.json`.
// The longest specifier comes first so `@coworker/ui` cannot swallow its children.
const uiAlias = Object.entries(uiManifest.exports ?? {})
  .flatMap(([subpath, target]) => {
    if (typeof target !== 'string') return []
    const find = subpath === '.' ? '@coworker/ui' : `@coworker/ui/${subpath.slice(2)}`
    return [
      [
        find,
        fileURLToPath(new URL(`../../packages/ui/${target.slice(2)}`, import.meta.url)),
      ] as const,
    ]
  })
  .sort(([left], [right]) => right.length - left.length)
  .map(([find, replacement]) => ({ find, replacement }))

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
      coworkerLogPlugin(),
      thirdPartyNoticesPlugin({
        root: fileURLToPath(new URL('.', import.meta.url)),
        intro:
          'The web application bundles the following packages. Each is under a permissive licence; the build stops if one is not.',
      }),
    ],
    resolve: {
      dedupe: ['react', 'react-dom'],
      alias: uiAlias,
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
        '/ws': {
          target: wsTarget,
          ws: true,
          changeOrigin: true,
        },
      },
    },
  }
})
