import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'
import { loadWorkspaceAliases } from './scripts/build/workspace-aliases.mjs'

const root = path.dirname(fileURLToPath(import.meta.url))

// Tests exercise workspace source directly so a stale `dist/` can never hide a
// regression. (`pnpm run conformance` deliberately keeps testing the built CLI.)
// Aliases come from each package's `exports` field: every runtime entry point is
// matched exactly, so new subpaths cannot drift out of the test configuration.
export default defineConfig({
  resolve: {
    alias: loadWorkspaceAliases(root),
  },
  test: {
    environment: 'node',
    include: [
      'packages/*/test/**/*.test.ts',
      'packages/*/test/**/*.test.tsx',
      'plugins/*/test/**/*.test.ts',
      'plugins/*/test/**/*.test.tsx',
      'scripts/test/**/*.test.ts',
    ],
    exclude: ['packages/conformance/**'],
    testTimeout: 30_000,
    hookTimeout: 30_000,
    expect: {
      poll: {
        // Vitest's 1s default expires under heavy parallel CI load (e.g. Chromium tests).
        timeout: 8_000,
      },
    },
    env: {
      COWORKER_IGNORE_DOTENV: '1',
      // Runtime logs would otherwise fill the test output; raise it to see them.
      COWORKER_LOG_LEVEL: process.env['COWORKER_LOG_LEVEL'] ?? 'error',
    },
  },
})
