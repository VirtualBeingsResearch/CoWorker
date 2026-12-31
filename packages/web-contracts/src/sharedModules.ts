/**
 * Current wire version of `@coworker/web-contracts`.
 *
 * Lives in this React-free module so Node build tools (`@coworker/plugin-build`,
 * Vite configs) can import it without pulling `react` into their dependency tree.
 */
export const WEB_CONTRACTS_API_VERSION = 1 as const

/**
 * Single source of truth for the minimal module specifiers shared between the
 * browser host shell (`apps/web`) and dynamically loaded Tier 2 ESM plugins
 * via W3C Import Maps.
 *
 * L2 domain UI subpaths (`@coworker/ui/im`, `@coworker/ui/node-admin`, etc.)
 * are intentionally excluded: plugins that use them bundle them into their own
 * `dist/web/` output so the host shell stays thin and preserves the L2 guard.
 */
export const SHARED_IMPORT_MAP_SPECIFIERS = [
  'react',
  'react-dom',
  'react-dom/client',
  'react/jsx-runtime',
  '@coworker/web-contracts',
  '@coworker/ui/primitives',
  '@coworker/ui/patterns',
  '@coworker/ui/icons',
  '@coworker/ui/portal',
  '@coworker/ui/keyboard-composition',
  '@coworker/ui/input-modality',
  '@coworker/ui/i18n',
] as const

export type SharedImportMapSpecifier = (typeof SHARED_IMPORT_MAP_SPECIFIERS)[number]
