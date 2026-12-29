# Development Guide

[中文](development.md) · English

[← Back to Development and Collaboration](README.en.md)

Read the [contributing guide](../../CONTRIBUTING.en.md) before submitting code. Report security issues privately according to the [security policy](../../SECURITY.en.md).

```bash
# Install workspace dependencies and build all TypeScript packages
pnpm install --frozen-lockfile
pnpm run build

# Install Chromium for the browser tool (once)
pnpm run browser:install chromium

# Type-check
pnpm run typecheck

# Lint and formatting
pnpm run lint
pnpm run format:check

# Run unit and E2E integration tests
pnpm test

# Run API conformance tests
pnpm run conformance

# Full local verification (version:check / build / typecheck / lint / format:check / test / conformance)
pnpm run verify

# CI-equivalent verification (adds web:test and packages/server/public/ freshness check)
pnpm run verify:ci

# Clean build outputs (never touches packages/server/public/, data/, or outbox/)
pnpm run build:clean

# Validate startup environment (tsx source check; use node packages/server/dist/cli.js --check for built dist)
pnpm run server:check

# Optional: install local offline Chroma vector memory for host dev (container bundles it)
uv sync --extra chroma
```

`pnpm run verify` runs `version:check`, `build`, `typecheck`, `lint`, `format:check`, `test`, and `conformance` in order and stops at the first failure. `pnpm run verify:ci` appends `web:test` and `web:build-freshness` (9 steps in total); `web:build-freshness` hashes `packages/server/public/`, runs `pnpm run web:build`, and compares the resulting directory tree — if the output changed (the committed bundle was stale), the step fails and asks you to review and commit the refreshed bundle. `pnpm run build:clean` removes the `dist` and `tsconfig.tsbuildinfo` outputs of `packages/*` and `plugins/*` plus root `*.tsbuildinfo` files (`--dry-run` lists the targets) and never touches `packages/server/public/`, `data/`, or `outbox/`. `pnpm run server:check` validates the source startup environment through tsx; `node packages/server/dist/cli.js --check` validates the built `dist`, so the two validate different things.

Tests set `COWORKER_IGNORE_DOTENV=1` so they do not read a `.env` file in the
repository root. Clear that variable in a test that needs to exercise dotenv
loading.

The repository uses **Node.js 24+** and **pnpm 10.19+** (`node:sqlite` requires Node 24+).
The administration interface source lives in `apps/web/` (`@coworker/web`), sharing the root `pnpm-lock.yaml`, ESLint, and Prettier configuration with the rest of the workspace; shared UI lives in `packages/ui` (`@coworker/ui`, see [CoWorker Shared UI](ui.en.md)), the IM protocol and runtime live in `packages/im-proto` and `packages/im-runtime`, and the DSH IM plugin lives in `packages/dsh-plugin`. Running `pnpm install --frozen-lockfile` at the repository root installs every workspace dependency; to install or refresh only Web dependencies, run `pnpm install --frozen-lockfile --filter @coworker/web...`. `web:dev`, `web:demo`, `web:test`, and `web:build` forward to `apps/web/` through `pnpm --filter @coworker/web run ...`, and `web:strings` refreshes `apps/web/src/i18n/hub.generated.json`:

```bash
pnpm run test:ui
pnpm run web:test
pnpm run web:build
pnpm run dsh:build
git status --short -- packages/server/public
```

The administration interface build output is written to `packages/server/public/`, which is served as static assets by `@coworker/server` and committed to the repository. The Web build is deterministic and its text output uses LF line endings (enforced by the root `.gitattributes`). `pnpm run verify:ci` verifies that the committed bundle matches a fresh `pnpm run web:build` and sets `COWORKER_BROWSER_TEST_REQUIRED=1` and `WEB_BROWSER_TEST_REQUIRED=1` so browser suites under `packages/ui/test/browser`, `packages/dsh-plugin/test/*.browser.test.ts`, and `apps/web/tests` fail instead of skipping when Chromium is missing.

On Debian or Ubuntu, use `pnpm run browser:install --with-deps chromium` if the required browser system libraries are missing.

### Dev Container

The checked-in [`.devcontainer`](../../.devcontainer/devcontainer.json) configuration runs the
development environment in Linux, providing consistent Node 24, pnpm, Playwright Chromium, and optional Linux Chroma/PyTorch dependencies without Intel macOS wheel limitations. Apple Silicon uses native `linux/arm64` without forced x86 emulation.

Install Docker Desktop (or a compatible container runtime) and the VS Code Dev Containers
extension, then run **Dev Containers: Reopen in Container** from the repository. The first build:

- installs Node.js 24, pnpm 10.19.0, Python 3.13/uv, and FFmpeg;
- installs optional Chroma dependencies and Playwright Chromium (for `plugins/tool-browser`) with Linux system libraries;
- configures no port forwarding by default; to open it from the host browser, forward `8000` (CoWorker API) manually in the VS Code Ports view — VS Code may also auto-forward ports it detects listening in the container.

The source checkout remains bind-mounted from the host. After creation, `pnpm install --frozen-lockfile && pnpm run build` runs automatically, and you can run the `pnpm ...` and test commands from this guide directly. Run **Dev Containers: Rebuild Container** after dependency or lockfile changes to refresh the cached layers.

The Dev Container is a Linux environment. It supports the TypeScript runtime, Web console, DSH plugin, and Relay
tests. The repository no longer ships a Tauri/Rust desktop client or macOS-specific packaging
workflow.

### Develop with the offline image

To run and debug only the Coworker service, reuse the published strict-offline image and mount the
current checkout directly at `/app`:

```bash
COWORKER_IMAGE=ghcr.io/virtualbeingsresearch/coworker:offline \
docker compose up --pull always --no-build
```

`/app` is both the workspace root and the runtime directory (ensure the host checkout has run `pnpm install && pnpm run build`, or use the named `coworker-workspace` volume). The image supplies Node.js 24, Chromium, FFmpeg, bundled Chroma plus a preloaded embedding model, and lightweight command-line tools including `vim-tiny`, `nano`, `less`, `jq`, and `ripgrep`. Rebuild `pnpm run build` and restart the container after TypeScript source changes. If `package.json`, `pnpm-lock.yaml`, `pyproject.toml`, or `uv.lock` changes, rebuild the image with `docker compose up --build`.

For a leaner image without the mem0/Chroma dependencies or a preloaded embedding model that defaults to
the `file` memory backend, build or use the `lite-offline` target:

```bash
docker build --target lite-offline --build-arg WITH_MEM0=false -t coworker:lite-offline .
# or use the published image via Compose
COWORKER_IMAGE=ghcr.io/virtualbeingsresearch/coworker:lite-offline \
docker compose up --pull always --no-build
```

To clean runtime caches and data, see:

```bash
pnpm run cleanup -- status
```

[← Back to project home](../../README.en.md)
