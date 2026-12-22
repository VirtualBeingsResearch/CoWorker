# Desktop Protocol and Versioning

[中文](desktop.md) · English

[← Back to Development and Collaboration](README.en.md)

> The legacy Tauri desktop client, Rust workspace, and `/api/desktop-updates/*` update service have been retired. This page documents the Desktop Stream protocol retained on the server and the repository's versioning and release workflow.

## Desktop Stream protocol

`@coworker/channels` and `@coworker/server` retain the `coworker-desktop:*` Stream protocol so external workbench clients can register, publish conversation snapshots, exchange messages, and forward approval prompts with Coworker:

- **Identity and addressing**: `coworker-desktop:<desktop_id>:<actor_id>:<instance>` addresses independent actors (`local`, `codex`, `claude`), and each `conversation_id` is scoped to its actor.
- **Authentication**: Registration, messaging, SSE, and WebSocket connections for `coworker-desktop:*` always require `Authorization: Bearer <API__COMMUNICATION_TOKEN>` (falling back to the administrator token when no dedicated communication token is set, and returning `503` when neither is configured).
- **Snapshots and listing**: External clients publish project-grouped recent conversations via `desktop.actor.snapshot`. The server writes a compact index into pinned context (up to the 4 newest conversations per actor) and supports passive full queries via `communicate(..., extra={"operation": "list_conversations"})`.
- **Approvals and user input**: `desktop.approval.requested` and `desktop.user_input.requested` events notify Coworker and accept decisions or answers through `communicate(..., extra={"operation": "resolve_request", ...})`.

Related implementation and tests:

- [`packages/channels/src/desktop/desktopDispatcher.ts`](../../packages/channels/src/desktop/desktopDispatcher.ts)
- [`packages/channels/src/desktop/desktopRegistry.ts`](../../packages/channels/src/desktop/desktopRegistry.ts)
- [`packages/server/src/streamHub.ts`](../../packages/server/src/streamHub.ts)
- [Relay v1 protocol](../operations/relay-protocol.en.md)

Verify protocol behavior:

```bash
pnpm test packages/channels/test/desktopBridge.test.ts packages/server/test/streamHub.test.ts
```

## Versioning and releases

The root `VERSION` file is the single source of truth for the product version. The root `package.json`, every `packages/*/package.json`, `apps/web/package.json`, `pyproject.toml`, and `uv.lock` must match it. The repository no longer contains a Rust workspace, Tauri configuration, or desktop installers.

```bash
# Update VERSION and package manifests, then add changelog entries
pnpm run version:bump -- 0.7.0

# Run the same check as CI; tag builds also verify vX.Y.Z against VERSION
pnpm run version:check
```

`bump_version.ts` collects commits after the most recent `vX.Y.Z` tag for `CHANGELOG.md` (and still recognizes historical `coworker-desktop-vX.Y.Z` tags). If no release tag exists, it falls back to commits after the last change to `VERSION`. Hand-written notes under `## Unreleased` move into `## X.Y.Z - Unreleased` while keeping an empty `## Unreleased` section at the top; existing manual content for the target version is preserved.

### Release workflows

1. **Prepare release PR**: Run `Prepare CoWorker Release` (`.github/workflows/prepare-release.yml`) from the default branch with a version without the `v` prefix. It runs `bump_version.ts`, version checks, build, typecheck, and tests, verifies that changes stay within the version file allowlist, and opens a `chore/release-vX.Y.Z` pull request.
   - Configure `RELEASE_PR_TOKEN` in Actions secrets (with **Pull requests: write**; used only to open the PR, not to push the branch).
2. **Build revisable draft**: After merging the preparation PR, run `Build CoWorker Release Draft` (`.github/workflows/draft-release.yml`) from the default branch with the `vX.Y.Z` tag. Once it confirms that the tag matches `VERSION` and no final tag exists yet, it creates a revisable GitHub Release draft under the temporary `release-candidate-vX.Y.Z` tag. If review uncovers a fix, merge it to `main` and rerun with the same tag.
3. **Publish release**: Once the draft is approved, run `Publish CoWorker Release` (`.github/workflows/release.yml`) from the default branch. It creates the immutable `vX.Y.Z` tag, publishes the Release, deletes the temporary candidate tag, opens the changelog finalization PR via `scripts/finalize_changelog.ts`, and triggers container (`container-release.yml`) and Relay (`relay-release.yml`) releases.

[← Back to project home](../../README.en.md)
