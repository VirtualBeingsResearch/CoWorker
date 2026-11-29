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

export default defineConfig({
  resolve: { alias },
  test: {
    environment: 'node',
    include: ['packages/*/test/**/*.test.ts', 'scripts/test/**/*.test.ts'],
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
