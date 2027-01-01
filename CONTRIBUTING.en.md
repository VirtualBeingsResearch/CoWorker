# Contributing to Coworker

[中文](CONTRIBUTING.md) · English

Thanks for contributing. Keep changes focused, explain the user-visible outcome, and add the
smallest test that would fail without the change.

For security issues, follow [SECURITY.en.md](SECURITY.en.md) instead of opening a public issue.

## Development setup

Requirements:

- Node.js 24+ (CI and Dev Container use Node 24; runtime `node:sqlite` requires Node ≥ 24)
- [pnpm](https://pnpm.io/) 10.19+ (`corepack enable` or `npm install -g pnpm@10.19.0`)
- Go 1.27.5+ for Relay changes
- Optional: Python 3.13+ and [uv](https://docs.astral.sh/uv/) if running local offline Chroma (`uv sync --extra chroma`) or editing container dependencies

Install the TypeScript monorepo dependencies and build packages:

```bash
pnpm install --frozen-lockfile
pnpm run build
```

When running locally against `mem0` + local offline Chroma vector memory instead of the default `file` backend, install Chroma yourself (container images bundle Chroma automatically when `WITH_MEM0=true`):

```bash
# Option A: install into a project venv via uv
uv sync --extra chroma
# Option B: install chromadb CLI separately or set COWORKER_CHROMA_URL
```

Install Chromium once if you work on the browser tool or run browser integration tests:

```bash
pnpm run browser:install chromium
```

On Debian or Ubuntu, use `pnpm run browser:install --with-deps chromium` when the required system
libraries are not already installed.

`pnpm install --frozen-lockfile` installs dependencies across the entire pnpm workspace, including the Web management frontend `@coworker/web` under `apps/web/`. To install or refresh only Web dependencies:

```bash
pnpm install --frozen-lockfile --filter @coworker/web...
```

From the repository root, run `pnpm run web:dev`, `pnpm run web:demo`, `pnpm run web:test`, and `pnpm run web:build`; `pnpm run web:strings` refreshes the generated Web copy. `web:dev`, `web:demo`, `web:test`, and `web:build` forward to `apps/web/` through `pnpm --filter @coworker/web run ...`, and Web build output is written to `packages/server/public/`. Build and manage the DSH IM plugin with `pnpm run dsh:build`, `pnpm run dsh:install -- --profile <name>`, and `pnpm run dsh:uninstall -- --profile <name>`.

Never commit `.env`, `providers.json`, credentials, logs, exported configuration, or files under
runtime data directories. Use the checked-in `*.example` files for shareable configuration.

## Checks

Run the checks relevant to the files you changed. Pull requests run all of these in CI.

```bash
# Full local verification
pnpm run verify

# CI-equivalent verification (includes web:test and packages/server/public/ freshness check)
pnpm run verify:ci
```

`pnpm run verify` runs `version:check`, `build`, `typecheck`, `lint`, `format:check`, `test`, and `conformance` in order and stops at the first failure. `pnpm run verify:ci` appends `web:test` and `web:build-freshness` (9 steps in total) and sets `COWORKER_BROWSER_TEST_REQUIRED=1` and `WEB_BROWSER_TEST_REQUIRED=1` so browser tests fail instead of skipping when Chromium is missing. `web:build-freshness` hashes `packages/server/public/`, runs `pnpm run web:build`, and compares the resulting directory tree; if the output changed, the committed Web bundle was stale and the step fails so you can review and commit the refreshed `packages/server/public/`. `pnpm run test:ui` runs the non-browser `@coworker/ui` regression suite.

You can also run individual checks directly:

```bash
# TypeScript runtime & scripts
pnpm run version:check
pnpm run build:clean   # removes packages/* and plugins/* dist, tsconfig.tsbuildinfo, and root *.tsbuildinfo (--dry-run lists them)
pnpm run build
pnpm run typecheck
pnpm run lint
pnpm run format:check
pnpm test
pnpm run test:ui
pnpm run conformance
pnpm run server:check  # validates sources through tsx; node packages/server/dist/cli.js --check validates built dist

# Container Python dependency lockfile (when pyproject.toml changes)
uv lock --check

# Web application (source in apps/web/, pnpm workspace project @coworker/web) & DSH IM plugin
pnpm run web:test
pnpm run web:build
pnpm run dsh:build
git status --short -- packages/server/public
```

## Pull requests

- Keep one logical change per pull request.
- Add or update tests for behavior changes.
- Update README or examples when commands, configuration, or public behavior change.
- Paired pages under `docs/` use `<name>.md` for Chinese and `<name>.en.md` for English. Root
  `CONTRIBUTING.md` and `SECURITY.md` use the same convention with `.en.md` companions. Update
  both versions together, keeping commands, configuration names, and product terms consistent.
- Do not add hard-coded natural-language strings for Coworker-owned runtime text (tools, API
  responses, channel output, runtime notices, or model-facing prompts). Keep cross-plugin core
  translations in domain TOML catalogs under `packages/i18n/catalogs/<locale>/` (updating `en`
  and `zh-CN` together) and call `tr("catalog.key", ...)` at the call site. Plugin-owned text lives
  inside the plugin package: `plugins/<slug>/locales/{zh-CN,en}.json` holds declarative-settings
  and browser-UI strings only, while `plugins/<slug>/locales/runtime.{zh-CN,en}.json` holds Node
  runtime strings (API errors, diagnostics/notices, tool schemas and tool results) and must never
  be imported by `src/web/`. Plugin Node code reads it through
  `createPluginTranslator(namespace, fallbackDictionaries)` (following `currentLocale()` /
  `withLocale()`) and registers the dictionaries through `ctx.i18n?.register(...)` in `apply()`
  with `I18N_SERVICE.id` in `manifest.optionalRequires`; the host revokes the registration on
  disable or reload, and pure unit tests without a host fall back to the bundled dictionaries.
  Keep semantic keys and `{{placeholder}}` sets identical across every locale; never translate
  protocol names, IDs, enum values, timestamps, file paths, or user/third-party text. Add or
  update tests for both locale outputs when behavior is user-visible, rebuild `@coworker/i18n`
  (`pnpm run build`) to refresh `packages/i18n/dist/catalogs.json`, and run
  `pnpm test packages/i18n/test/i18n.test.ts scripts/test/pluginI18n.test.ts`.
- Localized user assets use companion files (`SKILL.en.md`, `PALACE.en.md`, or `MODE.en.md`).
  Only the documented prose fields may differ; stable metadata remains in the original file.
- Identity prose and `data/thinking.md` are model-authored runtime state and never use localized
  companions.
- Do not edit `CHANGELOG.md` in ordinary pull requests. Release automation generates the next
  release section while preserving its hand-written `Unreleased` notes. Maintain those notes only
  in dedicated release-preparation or changelog-maintenance work, and use clear conventional
  commit and pull-request titles that describe user-visible outcomes.
- When a change affects prompts sent to the model—including main-line, sprite, bubble, or
  background-flow system prompt templates and sections, tool schema descriptions,
  runtime-injected messages or tool result notices, and their assembly order, trigger conditions,
  or context budget/truncation rules—document in the pull request description: the affected model
  flow and injection site, the exact added or changed content (or a rendered before/after
  comparison, including `{{placeholder}}` meanings and `zh-CN`/`en` semantic parity), the trigger
  and assembly rules, and the intended model behavior change plus side effects (such as token
  cost, prompt-cache prefix stability, or trust boundaries). Pure spelling, punctuation, or
  formatting fixes with no semantic or rule changes only need a brief note.
- Call out migrations, compatibility breaks, security implications, and checks you could not run.

By contributing, you agree that your contribution is licensed under the repository's MIT License.
