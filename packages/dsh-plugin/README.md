# Coworker IM for DeepSeek Harness

Open **Coworker IM** in the DSH sidebar for direct messages, rooms, and Spaces. Open Pairing from the same panel to connect trusted nodes. See the workspace’s Desktop/IM guide for configuration and connectivity. This bundle supports DeepSeek Harness `0.3.0-rc.1` and later `0.3.x` releases, and DeepSeek Harness `0.4.0-rc.1` and later `0.4.x` releases.

在 DSH 侧栏打开 **搭档 IM**，即可查看私信、房间和 Space，并在同一面板内配对可信节点。配置和连接步骤见工作区的 Desktop/IM 指南。此插件适用于 DeepSeek Harness `0.3.0-rc.1` 及其后的 `0.3.x` 版本，以及 DeepSeek Harness `0.4.0-rc.1` 及其后的 `0.4.x` 版本。

## Install and uninstall / 安装与卸载

The installer lives in `scripts/manage.mjs`. From the repository root:

安装脚本位于 `scripts/manage.mjs`，在仓库根目录执行：

```bash
# Dev link: build dist/bundle and add it to the profile (default mode)
pnpm run dsh:install -- --profile dev

# Install an existing .tgz or bundle directory
pnpm run dsh:install -- --profile dev --artifact packages/dsh-plugin/.artifacts/<name>.tgz

# Read-only preview of any install or uninstall
pnpm run dsh:install -- --profile dev --dry-run
pnpm run dsh:uninstall -- --profile dev --dry-run

# Remove the plugin registration; local chat data and credentials stay
pnpm run dsh:uninstall -- --profile dev
```

From `packages/dsh-plugin` the same entry points are `pnpm run plugin:install -- ...` and `pnpm run plugin:uninstall -- ...` (the package deliberately has no `install` / `uninstall` lifecycle script names). A leading `--` forwarded by pnpm is ignored.

在 `packages/dsh-plugin` 目录下等价入口为 `pnpm run plugin:install -- ...` 与 `pnpm run plugin:uninstall -- ...`（包内刻意不使用 `install` / `uninstall` 钩子名）。pnpm 转发的起始 `--` 会被忽略。

### Options / 选项

| Option | Meaning |
| --- | --- |
| `--profile <name>` | **Required.** Also read from `COWORKER_DSH_PROFILE` when the flag is absent. Must match `/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/`. There is no implicit `web` profile; omit it and the command exits with code `2` and examples such as `--profile web` / `--profile dev`. |
| `--artifact <path>` | `install` only. An existing `.tgz` (mode `artifact-tgz`) or bundle directory. |
| `--no-build` | `install` only. Skip the dev build and reuse the existing `packages/dsh-plugin/dist/bundle`. |
| `--allow-external-dir` | `install` only. Allow an `--artifact` bundle directory outside the repository (mode `external-dir-link`). Prints a Windows `link:` risk warning. |
| `--dsh-bin <path>` | Use this `dsh` executable instead of resolving `dsh` on `PATH`. |
| `--dry-run` | Validate arguments and the target, run only read-only checks, print planned commands, and change nothing. |
| `-h`, `--help` | Show help. |

`uninstall` accepts only `--profile`, `--dsh-bin` and `--dry-run`; passing `--no-build`, `--artifact` or `--allow-external-dir` is rejected with exit code `2`.

`uninstall` 只接受 `--profile`、`--dsh-bin` 与 `--dry-run`；传入 `--no-build`、`--artifact` 或 `--allow-external-dir` 会以退出码 `2` 拒绝。

## Install modes / 安装模式

| Mode | Target | Behaviour |
| --- | --- | --- |
| `dev-link` (default) | `packages/dsh-plugin/dist/bundle` | Builds the dev bundle unless `--no-build`, then runs one `dsh plugin --profile <name> add <dir>`. DSH records a `link:` to the directory, so `pnpm run dsh:build` (or `pnpm --filter @virtualbeings/dsh-plugin-coworker-im run build`) updates the installed plugin in place. |
| `artifact-tgz` | `<path-to.tgz>` → staged in `.artifacts/` | Hashes the source; stages it as `.artifacts/<base>-<sha8>.tgz` (validates an existing copy's sha256; writes `.tmp-<pid>-<rand>` then atomically renames). Always runs `dsh plugin --profile <name> add <stagedTgz>`. |
| `external-dir-link` | `--artifact <dir> --allow-external-dir` | Links the external directory directly (never copied into `.artifacts/`). On Windows, pnpm `link:` junctions can be cleared when switching between directory and `.tgz` installs; keep a backup. |

A directory target inside the repository is accepted only when its resolved real path is exactly `packages/dsh-plugin/dist/bundle`. Repository roots, `packages/dsh-plugin`, `src/`, and bundles containing `.git` or `src/` are refused with exit code `2`.

仓库内的目录目标只有经 `realpath` 解析后恰好等于 `packages/dsh-plugin/dist/bundle` 才允许安装；仓库根、`packages/dsh-plugin` 源码目录、`src/` 以及含 `.git` 或 `src/` 的 bundle 一律以退出码 `2` 拒绝。

All installs are a single atomic `dsh plugin add`; there is no destructive `remove` → `add` window.

所有安装都是单步 `dsh plugin add`，不存在先删后装的破坏性窗口。

## Build script / 构建脚本

```bash
pnpm run dsh:build        # dev bundle at packages/dsh-plugin/dist/bundle
node packages/dsh-plugin/scripts/build.mjs --help
```

- `--result-json <filePath>` atomically writes `{ name, version, mode, bundle, archive, sha256 }` after a successful build.

## Artifacts lifecycle / 产物生命周期

- `.artifacts/` is git-ignored and is **not** deleted by `pnpm run build:clean`; `dist/bundle` is build output and may be cleaned.
- DSH profiles reference a `.tgz` by absolute `file:` path, not by copying the bytes. Do not delete an `.artifacts/*.tgz` that a profile still references.

## Dry-run / 只读预演

`--dry-run` keeps every validation rule and reads the target's sha256, while changing nothing:

- no `build`, no `.artifacts/` or temporary files, no `dsh plugin add` / `remove`, and no profile initialization;
- only the read-only `dsh --version` check runs, plus hash/target reads; planned commands are printed with a `[dry-run]` prefix;
- `uninstall --dry-run` reads only `$DSH_HOME/profiles/<name>/package.json`.

## Uninstall / 卸载

`uninstall` first checks `$DSH_HOME/profiles/<name>/package.json` (default `DSH_HOME` is `~/.dsh`). If the profile was never initialized, it prints that and exits `0` without calling `dsh`. Repeating `uninstall` is an idempotent exit `0`. Local chat data and credentials under the profile are left untouched.

## DSH version, reload and exit codes / 版本、重载与退出码

- **DSH `0.3.x`/`0.4.x` only (tested with `0.3.0-rc.4` and `0.4.0-rc.1`).** At startup the installer runs `dsh --version`; a version outside `0.3.x`/`0.4.x` prints a compatibility warning but is not blocked.
- **Reload / restart:** after an install, uninstall, or `dsh:build`, reload the DSH profile — restart DSH or start it with `dsh --profile <name>` — to load the updated plugin.
- **Exit codes:** `0` success or nothing to do, `1` runtime failure, `2` usage error or invalid target.

## Test dependencies / 测试依赖

`@coworker/core` stays in `devDependencies` only because the cross-node integration tests under `test/` import its sources directly (`../../core/src/...`); the plugin bundle itself imports `@coworker/im-runtime` and never loads `@coworker/core`. Browser tests resolve `playwright` from this package's own `devDependencies`.

## Verification / 验证

```bash
pnpm exec vitest run packages/dsh-plugin/test/manage.test.ts
```
