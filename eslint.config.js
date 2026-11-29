import path from 'node:path'
import { fileURLToPath } from 'node:url'
import js from '@eslint/js'
import prettier from 'eslint-config-prettier'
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
      '**/build/**',
      'packages/server/public/**',
      '.worktrees/**',
      'coworker-ts/**',
      'outbox/**',
      '.coworker/**',
      '.zcode/**',
      '.venv/**',
      'data/**',
      'build/**',
      // Web and Desktop keep their own toolchains.
      'web/**',
      'apps/**',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  prettier,
  {
    files: ['**/*.{js,mjs,cjs,ts}'],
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
      // Runtime code logs through @coworker/core's logger; CLI output uses process.stdout.
      'no-console': 'error',
      'no-var': 'error',
      'prefer-const': 'error',
    },
  },
  {
    // The logger is the one runtime module that writes to the console.
    files: ['packages/core/src/logger.ts'],
    rules: {
      'no-console': 'off',
    },
  },
  {
    // Tests and scripts may reference the built CLI and repository layout.
    files: ['**/test/**/*.ts', '**/tests/**/*.ts', 'scripts/**/*.ts', '*.config.ts'],
    rules: {
      '@typescript-eslint/no-unsafe-function-type': 'off',
      // Tests and standalone maintenance scripts report directly.
      'no-console': 'off',
    },
  },
)
