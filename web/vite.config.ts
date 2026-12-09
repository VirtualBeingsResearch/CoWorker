import { defineConfig, loadEnv, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';

function uiNotices(): Plugin {
  return {
    name: 'coworker-ui-notices',
    apply: 'build',
    generateBundle() {
      this.emitFile({
        type: 'asset',
        fileName: 'THIRD_PARTY_NOTICES.md',
        source: readFileSync(new URL('../packages/ui/THIRD_PARTY_NOTICES.md', import.meta.url)),
      });
    },
  };
}

function coworkerLogPlugin(): Plugin {
  return {
    name: 'coworker-log',
    configureServer(server) {
      server.middlewares.use('/__coworker_log', (req, res) => {
        if (req.method !== 'POST') {
          res.statusCode = 405;
          res.end();
          return;
        }
        let body = '';
        req.on('data', chunk => { body += chunk; });
        req.on('end', () => {
          try {
            const evt = JSON.parse(body || '{}');
            server.config.logger.info(`[coworker-chat:${evt.type || 'info'}] ${evt.time || ''} ${evt.message || ''}`);
          } catch {
            server.config.logger.info(`[coworker-chat:info] ${body}`);
          }
          res.statusCode = 204;
          res.end();
        });
      });
    },
  };
}

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '');
  const apiTarget = (env.VITE_API_BASE_URL || 'http://127.0.0.1:8000').replace(/\/$/, '');
  const wsTarget = (env.VITE_WS_BASE_URL || apiTarget.replace(/^http/, 'ws')).replace(/\/$/, '');

  return {
    plugins: [react(), coworkerLogPlugin(), uiNotices()],
    resolve: {
      dedupe: ['react', 'react-dom'],
      alias: Object.entries({
        '@coworker/ui/primitives': 'primitives/index.ts',
        '@coworker/ui/patterns': 'patterns/index.ts',
        '@coworker/ui/portal': 'hooks/portal.tsx',
        '@coworker/ui/keyboard-composition': 'hooks/keyboard-composition.ts',
        '@coworker/ui/theme/web.css': 'styles/web.css',
        '@coworker/ui/theme/dsh-host.css': 'styles/dsh-host.css',
        '@coworker/ui/theme': 'theme.ts',
        '@coworker/ui': 'index.ts',
      }).map(([find, file]) => ({
        find,
        replacement: fileURLToPath(new URL(`../packages/ui/src/${file}`, import.meta.url)),
      })),
    },
    build: {
      // Ship the management UI inside @coworker/server/public so source and
      // Docker builds expose the same built SPA.
      outDir: '../packages/server/public',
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
  };
});
