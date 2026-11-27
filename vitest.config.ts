import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    environment: 'node',
    include: ['packages/*/test/**/*.test.ts', 'scripts/test/**/*.test.ts'],
    exclude: ['packages/conformance/**'],
    testTimeout: 30_000,
    hookTimeout: 30_000,
    env: {
      COWORKER_IGNORE_DOTENV: '1',
    },
  },
})
