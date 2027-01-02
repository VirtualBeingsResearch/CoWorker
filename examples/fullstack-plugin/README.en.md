# Full-Stack External Plugin Example (`examples/fullstack-plugin`)

[中文](README.md) · English

This is a standalone external plugin template that lives **outside the CoWorker workspace** and demonstrates all three frontend extension tiers without modifying `apps/web` or rebuilding the host SPA:

1. **Tier 1 · Declarative Settings Form**: contributes `declarativeConfig` to `server:web.ui` (backed by `plugins.config.local:fullstack-example`), including string, select, conditional visibility (`visibleWhen`), and redacted `secret` fields.
2. **Tier 2 · Embedded Dynamic ESM (Dual-Surface)**: compiles `src/web/index.tsx` to `dist/web/` via `@coworker/plugin-build`, sharing host W3C Import Map singletons (`react`, `@coworker/web-contracts`, and the curated `@coworker/ui` L1 subset) across both `/admin` (`/admin/p/fullstack-example`, sidebar nav, ⌘K command) and `/` (topbar action, status card, ChatDock toolbar chip).
3. **Tier 3 · Standalone Full-Page Micro-App**: serves `standalone/index.html`, `styles.css`, and `app.js` at `/p/fullstack-example` under a strict Content-Security-Policy with zero inline scripts or styles.

## Layout

```text
examples/fullstack-plugin/
├── package.json              # Standalone manifest (coworker.web.entry = src/web/index.tsx)
├── tsconfig.json             # Node build config (emits dist/index.js)
├── tsconfig.web.json         # Browser typecheck config
├── locales/
│   ├── zh-CN.json            # Browser / Tier 1 UI dictionaries (strictly aligned keys)
│   ├── en.json
│   ├── runtime.zh-CN.json    # Node runtime string pairs (may be empty objects)
│   └── runtime.en.json
├── src/
│   ├── index.ts              # Default CoworkerPlugin export
│   ├── plugin.ts             # Node side: optional admin endpoint + server:web.ui (Tier 1/2/3)
│   └── web/
│       ├── index.tsx         # Lightweight registration entry (heavy views split via React.lazy)
│       ├── AdminPage.tsx     # Admin page (Toast, dirty guard, config mirror, admin API)
│       ├── PublicWidgets.tsx # Public surface slot components
│       ├── fullstackExample.module.css # CSS Modules + --cw-* tokens only
│       ├── constants.ts
│       └── css.d.ts
├── standalone/               # Tier 3 standalone micro-app assets
│   ├── index.html
│   ├── styles.css
│   └── app.js
└── test/
    └── webPlugin.test.ts     # Standalone tests powered by @coworker/web-testing
```

## Alignment with Current Plugin Conventions

- This template shows a **standalone external plugin** outside the repo (`trustTier: 'local'`). For a new **built-in** plugin in this repository, run `pnpm plugin:new --slug <name> --tier <1|2> --category <category>` to generate the workspace skeleton, then register `builtinAssembly.ts` and the sorted index rows in `docs/development/plugins.{md,en.md}` as instructed.
- The server manifest declares `target: 'node'` and bilingual metadata; the browser entry declares `target: 'browser'` with `manifest.version` kept in sync with release versions (`version:check` enforces this for built-ins).
- Tier 1 binding always uses `{ mode: 'plugin_config', pluginId }`; UI copy lives in `locales/{zh-CN,en}.json` and Node runtime copy in `locales/runtime.{zh-CN,en}.json`, with identical key sets per pair.

## Build & Test

After building the CoWorker workspace (`pnpm run build` at the repo root):

```bash
cd examples/fullstack-plugin
pnpm install --ignore-workspace
pnpm run typecheck
pnpm run build
pnpm run test
```

`pnpm run build` executes:

1. `tsc -p tsconfig.json` → emits `dist/index.js` (Node plugin entry).
2. `coworker-plugin-build` → emits `dist/web/` (`index.js`, `chunks/*`, `index.css`, `manifest.json`, `THIRD_PARTY_NOTICES.md`) and fails if any shared Import Map singleton is accidentally bundled.

> When copying this directory outside the CoWorker checkout, replace the `link:../../packages/*` dependency specifiers in `package.json` with published package versions or tarballs generated via `pnpm pack` (which rewrites internal `workspace:*` dependencies automatically), and set `@types/react` back to a semver range (such as `^19.3.4`).

## Mount in CoWorker Server

External local plugins run with full host-process privileges on the Node side and same-origin trust in the browser. Loading is disabled by default and requires two explicit opt-ins:

```bash
export COWORKER_ALLOW_EXTERNAL_PLUGINS=1
export PLUGINS__EXTERNAL='["/abs/path/to/examples/fullstack-plugin/dist/index.js"]'
```

Or set `COWORKER_ALLOW_EXTERNAL_PLUGINS=1` (or `PLUGINS__ALLOW_EXTERNAL=true`) in the environment and list only the allowlisted path in `admin_config.json` (`plugins.allow_external` is controlled exclusively via environment variables):

```json
{
  "plugins": {
    "external": ["/abs/path/to/examples/fullstack-plugin/dist/index.js"]
  }
}
```

Once started:

- **Settings → Plugins** displays `local:fullstack-example` with `Tier 1 declarative`, `Tier 2 active`, `Tier 3 standalone`, and `admin` / `public` surface tags;
- The admin sidebar mounts **Full-Stack Example** (`/admin/p/fullstack-example`), and Settings mounts the declarative form;
- The public home `/` renders the topbar link, front status card, and ChatDock composer chip;
- `/p/fullstack-example` returns the standalone HTML document with its strict `Content-Security-Policy` header;
- Disabling the plugin removes navigation, cards, styles, and route dirty guards live without reloading, and previously issued asset URLs immediately return `404`.
