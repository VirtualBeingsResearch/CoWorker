import path from 'node:path'
import { fileURLToPath } from 'node:url'
import js from '@eslint/js'
import prettier from 'eslint-config-prettier'
import reactHooks from 'eslint-plugin-react-hooks'
import globals from 'globals'
import tseslint from 'typescript-eslint'
import { gitIgnored } from './scripts/git-ignored-paths.mjs'

const root = path.dirname(fileURLToPath(import.meta.url))

export default tseslint.config(
  // What Git ignores, down to the directories tools ignore for themselves.
  // Empty without Git, so the next list still has to stand alone.
  { ignores: gitIgnored(root) },
  {
    // Build output, local trees and the frontends, whether or not Git knows them.
    ignores: [
      '**/dist/**',
      '**/node_modules/**',
      'packages/server/public/**',
      'packages/dsh-plugin/.artifacts/**',
      '.worktrees/**',
      'outbox/**',
      '.coworker/**',
      '.zcode/**',
      '.venv/**',
      'data/**',
      'build/**',
      // The relay keeps its own Go toolchain; apps/web is linted by this config.
      'apps/coworker-relay/**',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  prettier,
  {
    files: ['**/*.{js,mjs,cjs,ts,tsx}'],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
      globals: { ...globals.node },
    },
    rules: {
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_' },
      ],
      '@typescript-eslint/consistent-type-imports': ['error', { prefer: 'type-imports' }],
      eqeqeq: ['error', 'always', { null: 'ignore' }],
      // Runtime code logs through @coworker/logging; CLI output uses process.stdout.
      'no-console': 'error',
      'no-var': 'error',
      'prefer-const': 'error',
    },
  },
  {
    // The web application and browser plugin modules bundle to the browser;
    // React hooks rules catch stale closures across all web surfaces.
    files: [
      'apps/web/src/**/*.{ts,tsx}',
      'packages/web-contracts/src/**/*.{ts,tsx}',
      'packages/web-testing/src/**/*.{ts,tsx}',
      'plugins/*/src/web/**/*.{ts,tsx}',
      'examples/fullstack-plugin/src/web/**/*.{ts,tsx}',
    ],
    languageOptions: {
      globals: { ...globals.browser },
    },
    plugins: {
      'react-hooks': reactHooks,
    },
    rules: {
      'react-hooks/rules-of-hooks': 'error',
      'react-hooks/exhaustive-deps': 'warn',
    },
  },
  {
    // Standalone browser scripts in the external plugin example.
    files: ['examples/fullstack-plugin/standalone/**/*.js'],
    languageOptions: {
      globals: { ...globals.browser },
    },
  },
  {
    // Web tests run in Node but drive browser globals inside pages and fixtures.
    files: ['apps/web/tests/**/*.mjs'],
    languageOptions: {
      globals: { ...globals.browser },
    },
  },
  {
    // The logger is the one runtime module that writes to the console.
    files: ['packages/logging/src/logger.ts'],
    rules: {
      'no-console': 'off',
    },
  },
  {
    // The isomorphic plugin-host core falls back to a console adapter because
    // @coworker/logging is Node-only; entry points inject real loggers.
    files: ['packages/plugin-host/src/coreHost.ts'],
    rules: {
      'no-console': 'off',
    },
  },
  {
    // Tests and scripts may reference the built CLI and repository layout.
    files: [
      '**/test/**/*.ts',
      '**/test/**/*.tsx',
      '**/tests/**/*.ts',
      'scripts/**/*.ts',
      '*.config.ts',
    ],
    rules: {
      '@typescript-eslint/no-unsafe-function-type': 'off',
      // Tests and standalone maintenance scripts report directly.
      'no-console': 'off',
    },
  },
)
