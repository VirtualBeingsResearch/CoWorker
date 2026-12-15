import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

const root = path.dirname(fileURLToPath(import.meta.url))

// Tests exercise workspace source directly so a stale `dist/` can never hide a
// regression. (`pnpm run conformance` deliberately keeps testing the built CLI.)
const workspacePackages = ['channels', 'contracts', 'core', 'i18n', 'memory', 'migrate', 'server']
const alias = Object.fromEntries(
  workspacePackages.map((name) => [
    `@coworker/${name}`,
    path.join(root, 'packages', name, 'src', 'index.ts'),
  ]),
)
Object.assign(alias, {
  // Subpaths first: a general alias would also match everything below it.
  '@coworker/platform-core/collab': path.join(root, 'packages/platform-core/src/collab/index.ts'),
  '@coworker/platform-core/modules': path.join(root, 'packages/platform-core/src/modules/index.ts'),
  '@coworker/platform-core/host': path.join(root, 'packages/platform-core/src/host/index.ts'),
  '@coworker/platform-core/local': path.join(root, 'packages/platform-core/src/host/local.ts'),
  '@coworker/platform-core/oidc': path.join(root, 'packages/platform-core/src/auth/oidc/index.ts'),
  '@coworker/platform-core/doc-schema': path.join(
    root,
    'packages/platform-core/src/collab/schema.ts',
  ),
  '@coworker/platform-core/doc-blocks': path.join(
    root,
    'packages/platform-core/src/collab/blocks.ts',
  ),
  '@coworker/platform-core/canonical-uri': path.join(
    root,
    'packages/platform-core/src/canonicalUri.ts',
  ),
  '@coworker/platform-core/oauth-client': path.join(
    root,
    'packages/platform-core/src/auth/oauth-client.ts',
  ),
  '@coworker/platform-core': path.join(root, 'packages/platform-core/src/index.ts'),
  '@coworker/platform-server': path.join(root, 'packages/platform-server/src/index.ts'),
  '@coworker/platform-storage-pg': path.join(root, 'packages/platform-storage-pg/src/index.ts'),
  '@coworker/platform-storage-sqlite': path.join(
    root,
    'packages/platform-storage-sqlite/src/index.ts',
  ),
  '@virtualbeings/im-proto/wire': path.join(root, 'packages/im-proto/src/wire/index.ts'),
  '@virtualbeings/im-proto/node': path.join(root, 'packages/im-proto/src/node/index.ts'),
  '@virtualbeings/im-proto/storage': path.join(root, 'packages/im-proto/src/storage/index.ts'),
  '@virtualbeings/im-proto/storage-memory': path.join(
    root,
    'packages/im-proto/src/storage/memory.ts',
  ),
  '@virtualbeings/im-proto/storage-sqlite': path.join(
    root,
    'packages/im-proto/src/storage/sqlite.ts',
  ),
  '@virtualbeings/im-proto': path.join(root, 'packages/im-proto/src/index.ts'),
})

export default defineConfig({
  resolve: {
    alias: {
      '@coworker/core/relay/crypto': path.join(root, 'packages/core/src/relay/crypto.ts'),
      '@coworker/core/relay/protocol': path.join(root, 'packages/core/src/relay/protocol.ts'),
      ...alias,
    },
  },
  test: {
    environment: 'node',
    // `.tsx` tests render the interface's own pieces to markup; they are typechecked by the package they are in.
    include: [
      'packages/*/test/**/*.test.ts',
      'packages/*/test/**/*.test.tsx',
      'scripts/test/**/*.test.ts',
    ],
    exclude: ['packages/conformance/**'],
    testTimeout: 30_000,
    hookTimeout: 30_000,
    env: {
      COWORKER_IGNORE_DOTENV: '1',
      // Runtime logs would otherwise fill the test output; raise it to see them.
      COWORKER_LOG_LEVEL: process.env['COWORKER_LOG_LEVEL'] ?? 'error',
    },
  },
})
