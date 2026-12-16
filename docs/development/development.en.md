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

# Optional: install local offline Chroma vector memory for host dev (container bundles it)
uv sync --extra chroma
```

Tests set `COWORKER_IGNORE_DOTENV=1` so they do not read a `.env` file in the
repository root. Clear that variable in a test that needs to exercise dotenv
loading.

The repository uses **Node.js 24+** and **pnpm 10.19+** (`node:sqlite` requires Node 24+).
The administration interface build output is written to `packages/server/public/`, which is served as static assets by `@coworker/server`:

```bash
npm ci --prefix web
npm --prefix web run build
git status --short -- packages/server/public
```

On Debian or Ubuntu, use `pnpm run browser:install --with-deps chromium` if the required browser system libraries are missing.

### Collaboration platform

The platform is in `packages/platform-core` (the kernel and its four modules, `im | doc | work | drive`),
`packages/platform-storage-sqlite` and `packages/platform-storage-pg` (the two storage adapters),
`packages/platform-server` (the server of its own), and `packages/platform-ui` (the interface); all of it is
inside `pnpm test`. The cases that need a real service — PostgreSQL, an S3-compatible store, and the PostgreSQL
half of the host's Space migration suite — are skipped on a machine that has none. To run them:

```bash
docker compose -f docker-compose.storage-test.yaml up -d --wait
PLATFORM_TEST_DATABASE_URL=postgres://platform:platform_test_only@127.0.0.1:55432/coworker_platform \
PLATFORM_TEST_S3_ENDPOINT=http://127.0.0.1:59000 \
pnpm test packages/platform-storage-sqlite packages/platform-storage-pg packages/platform-server \
  packages/platform-core packages/platform-ui packages/server/test/platformHost.test.ts
docker compose -f docker-compose.storage-test.yaml down --volumes
```

`PLATFORM_TEST_REQUIRED=1` turns a skip into a failure: a run that verified nothing does not pass. That is
how the `platform_storage` job in CI runs. The image `Dockerfile.platform` builds, with the PostgreSQL and
S3 that `docker-compose.platform.yaml` starts beside it, has its own black-box cases, which ask it over
HTTP (`export` the variables the comments at the top of that file name first). `-p` names the stack: it
has services named the same as the test stack above, and would take theirs over without one:

```bash
docker compose -p coworker-platform -f docker-compose.platform.yaml --profile s3 up -d --build --wait
PLATFORM_TEST_SERVER_URL=http://127.0.0.1:3000 PLATFORM_TEST_BOOTSTRAP_TOKEN=<the token the server was given> \
pnpm test packages/platform-server/test/container.test.ts
docker compose -p coworker-platform -f docker-compose.platform.yaml --profile s3 down --volumes
```

There are two UI test layers. Run the fast regression cases first; for browser acceptance, use required mode so a missing Chromium fails rather than skips. The CI `ts_runtime` job also enables required mode.

```bash
pnpm test packages/ui/test
pnpm test packages/platform-ui/test --exclude '**/*.browser.test.ts'
pnpm run browser:install chromium
PLATFORM_UI_BROWSER_REQUIRED=1 pnpm test packages/platform-ui/test/browser
```

Shared UI, platform domain views, Markdown/Search, and pure adapter tests live in `packages/ui/test`;
shared-component browser regressions live in `packages/ui/test/browser`.
`packages/platform-ui/test` keeps host tests for accounts, transport, schema assembly, and the full `test/browser/` acceptance suite.

The equivalent acceptance command in PowerShell is:

```powershell
$env:PLATFORM_UI_BROWSER_REQUIRED = '1'
pnpm test packages/platform-ui/test/browser
Remove-Item Env:PLATFORM_UI_BROWSER_REQUIRED
```

Browser specs are grouped by shell, chat, collaboration, accounts, and Web sign-in callback. Use Vitest's path filters and `-t` to target one case.
Each case uses fresh browser contexts, closes them afterward, and reports unexpected browser errors against that case.
Local test hosts provide HTTP, WebSocket and persistence. Callback tests use the actual Web entry and Chromium navigation, with a test double issuing the authorization code and tokens.
Set `PLATFORM_UI_SHOTS` to a local directory to save failure screenshots and screenshots explicitly taken by cases.

### v2 single-machine acceptance

Install Chromium and build the workspace as described above. To test workspace source and the local browser only:

```bash
pnpm run acceptance:single-machine --software-only
```

To include the standalone package, first run `pnpm --dir packages/dsh-plugin run build:standalone`. Pass the Node executable bundled with your local DSH installation and the **unpacked directory** for the current build (containing `dist/` and `runtime/`, not the `.tgz` itself). Use only a trusted executable and package:

```bash
pnpm run acceptance:single-machine --dsh-node "/path/to/DSH/node" --dsh-bundle "/path/to/unpacked-bundle"
```

The command runs stages in order and reports passes, failures, unrun stages, and timings. It exits nonzero if a required test is missing, skipped, or fails. `--software-only` explicitly marks the standalone stage as not run. The added real OIDC and WebRTC loopback cases are opt-in through this command and do not run in routine tests. Tests use local ports, temporary databases, and isolated browser contexts, not your usual DSH profile.

| v2 acceptance area | What one machine can verify |
| --- | --- |
| Web accounts and collaboration | Chromium checks switching Spaces and routing messages and approvals to the correct host across two local hosts, plus documents, boards, permissions, lost acknowledgements and reconnection. |
| Web sign-in | The real local OIDC provider handles account bootstrap, PKCE exchange, and token renewal and rotation. A separate callback case rejects mismatched `state`. |
| DSH / CoWorker interoperability | Real nodes cover pairing, channels and membership permissions, sealed private chat, attachments, room state sync, and migration. |
| DSH calls | Chromium exercises call controls across panels. Two real nodes carry signaling and WebRTC delivers media; the receiver checks audio energy, decoded camera frames, and a recognizable shared image. Media sources are synthetic. |
| DSH standalone package | DSH's bundled Node runs two instances from the same standalone package to check isolated identities and credentials, and pairing recovery after plugin disposal. This uses a plugin host fixture, not the installed DSH UI. |

The installed DSH UI and its system permissions, physical microphones/cameras and the native screen picker, external IdP configuration, and public NAT/TURN are outside the pass scope. Check media and networking using the [two-device voice-room acceptance](desktop.en.md#two-device-voice-room-acceptance). Record the commit, client/plugin versions, the actual hosts or devices, and the result. Mark unrun cases as not accepted.

### Dev Container

The checked-in [`.devcontainer`](../../.devcontainer/devcontainer.json) configuration runs the
development environment in Linux, providing consistent Node 24, pnpm, Playwright Chromium, and optional Linux Chroma/PyTorch dependencies without Intel macOS wheel limitations. Apple Silicon uses native `linux/arm64` without forced x86 emulation.

Install Docker Desktop (or a compatible container runtime) and the VS Code Dev Containers
extension, then run **Dev Containers: Reopen in Container** from the repository. The first build:

- installs Node.js 24, pnpm 10.19.0, Python 3.13/uv, and FFmpeg;
- installs optional Chroma dependencies and Playwright Chromium with Linux system libraries;
- configures no port forwarding by default; to open it from the host browser, forward `8000` (CoWorker API) manually in the VS Code Ports view — VS Code may also auto-forward ports it detects listening in the container.

The source checkout remains bind-mounted from the host. After creation, `pnpm install --frozen-lockfile && pnpm run build` runs automatically, and you can run the `pnpm ...`, `npm ...`, and test commands from this guide directly. Run **Dev Containers: Rebuild Container** after dependency or lockfile changes to refresh the cached layers.

The Dev Container is a Linux environment. It supports the TypeScript runtime, Web console, Relay,
and DSH plugin tests. The repository no longer ships a Tauri/Rust desktop client or macOS-specific
packaging steps.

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
