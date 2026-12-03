# Platform Support and Component Compatibility

[中文](platform-support.md) · English

[← Back to First Run](README.en.md)

This page describes platforms covered by current source and build workflows. It does not imply
that every platform has an official prebuilt package. `VERSION`, manifests, and release notes
are the version authority.

## Runtime requirements

| Component | Minimum development requirement | Platform notes |
|---|---|---|
| Coworker service | Node.js 24+ and pnpm 10.19+ | macOS Apple Silicon, Windows, Linux; use Dev Container or Docker on Intel macOS |
| browser tool | Playwright Chromium | Debian/Ubuntu may require system libraries through `--with-deps` |
| DSH plugin | Node.js 24+ and DSH Desktop/Web | Install from npm or the prebuilt `dsh-plugin` branch |
| Relay | Go 1.27.4+ to build, or Docker | v1 is single-node; do not share a bbolt volume |

The DSH plugin does not bundle the Coworker service, Codex CLI, or Claude Code CLI. It connects to
a separately running Coworker service and uses local agents registered with DSH when available.

## CPU and models

The optional local vector memory needs Python 3.13+ and uv (`uv sync --extra chroma`), which installs
Chroma and the sentence-transformers model used for local embeddings. The repository uses the PyTorch
CPU index on every platform by default. NVIDIA CUDA 13.0 on
Windows/Linux requires switching the `torch` source as described in `pyproject.toml`, then
regenerating the lock and syncing dependencies. Virtual environments and local wheel caches
contain architecture-specific binaries and do not work when copied between architectures.

The Docker offline image preloads an embedding model; runtime configuration must match the cache.
Conversation models normally use external Providers and do not become offline because the image is.

## Clients and release artifacts

| Surface | Common distribution |
|---|---|
| DSH Desktop/Web | npm package `@virtualbeings/dsh-plugin-coworker`, or the prebuilt `dsh-plugin` branch |
| Coworker service | Docker/GHCR container images, or running from source |
| Relay | Platform binaries or container images published by `relay-release.yml` |

Each component builds on its matching platform. The DSH plugin updates with DSH; the repository no
longer ships desktop installers or a Tauri updater.

## Protocol compatibility

- Desktop/Workbench registration and message envelopes currently use protocol version `1`.
- Relay v1 requires compatible Coworker, DSH plugin, and Relay protocol implementations.
- API v0.x responses may add fields; clients that ignore unknown fields stay compatible.
- `/api/admin/*` is an implementation contract for the matching Web console, not a stable SDK.
- Older releases do not receive security fixes by default; see the [Security Policy](../../SECURITY.en.md).

Read [Upgrading and Migration](../operations/upgrading.en.md) and release notes before combining versions.

[← Back to project home](../../README.en.md)
