# 参与 Coworker 贡献

中文 · [English](CONTRIBUTING.en.md)

感谢参与贡献。请让改动保持聚焦，说明用户可见的结果，并添加一个在没有该改动时会失败的最小测试。

安全问题请按 [安全策略](SECURITY.md) 私下报告，不要提交公开 issue。

## 开发环境

要求：

- Node.js 24+（CI 与 Dev Container 统一使用 Node 24；运行时 `node:sqlite` 要求 Node ≥ 24）
- [pnpm](https://pnpm.io/) 10.19+（可通过 `corepack enable` 或 `npm install -g pnpm@10.19.0` 安装）
- 修改 Relay 时需要 Go 1.27.5+
- 可选：如需本地离线 Chroma 向量记忆（`uv sync --extra chroma`）或修改容器依赖时，需要 Python 3.13+ 与 [uv](https://docs.astral.sh/uv/)

安装 TypeScript monorepo 依赖并构建各包：

```bash
pnpm install --frozen-lockfile
pnpm run build
```

本地如需测试或运行 `mem0` + 本地离线 Chroma 向量记忆而非默认 `file` 后端，请自行安装 Chroma（发布容器镜像在 `WITH_MEM0=true` 时已内置 Chroma）：

```bash
# 方式 A：通过 uv 安装到项目虚拟环境
uv sync --extra chroma
# 方式 B：自行安装 chromadb CLI 或配置外部 COWORKER_CHROMA_URL
```

如果要修改浏览器工具或运行浏览器集成测试，需要安装一次 Chromium：

```bash
pnpm run browser:install chromium
```

Debian 或 Ubuntu 缺少所需系统库时，使用 `pnpm run browser:install --with-deps chromium`。

`pnpm install --frozen-lockfile` 安装整个 pnpm workspace 的依赖，包括位于 `apps/web/`、名为 `@coworker/web` 的 Web 管理端项目。只需要安装或更新 Web 端依赖时执行：

```bash
pnpm install --frozen-lockfile --filter @coworker/web...
```

随后可在仓库根目录运行 `pnpm run web:dev`、`pnpm run web:demo`、`pnpm run web:test` 与 `pnpm run web:build`，并用 `pnpm run web:strings` 刷新 Web 生成文案。`web:dev`、`web:demo`、`web:test` 与 `web:build` 通过 `pnpm --filter @coworker/web run ...` 调用 `apps/web/` 中的同名脚本，Web 构建产物写入 `packages/server/public/`。DSH IM 插件通过 `pnpm run dsh:build`、`pnpm run dsh:install -- --profile <name>` 与 `pnpm run dsh:uninstall -- --profile <name>` 构建与管理。

不要提交 `.env`、`providers.json`、凭据、日志、导出的配置或运行时数据目录中的文件。可共享配置应使用仓库内的 `*.example` 文件。

## 检查

运行与改动文件相关的检查。Pull request 会在 CI 中运行全部检查。

```bash
# 完整检查（本地）
pnpm run verify

# CI 等价的完整检查（含 web:test 与 packages/server/public/ 新鲜度校验）
pnpm run verify:ci
```

`pnpm run verify` 顺序执行 `version:check`、`build`、`typecheck`、`lint`、`format:check`、`test` 与 `conformance`，并在第一个失败的步骤停止。`pnpm run verify:ci` 还会追加 `web:test` 与 `web:build-freshness` 两个步骤（共 9 步），并开启 `COWORKER_BROWSER_TEST_REQUIRED=1` 与 `WEB_BROWSER_TEST_REQUIRED=1`（缺少 Chromium 时浏览器用例直接失败而不是跳过）。`web:build-freshness` 会先记录 `packages/server/public/` 的内容哈希，再执行 `pnpm run web:build` 并比较前后目录树；产物有变化说明提交的 Web 构建产物过期，该步骤失败并提示审阅、提交刷新后的 `packages/server/public/`。`pnpm run test:ui` 运行无需浏览器的 `@coworker/ui` 快速回归。

也可以单独运行各项检查：

```bash
# TypeScript 运行时与维护脚本
pnpm run version:check
pnpm run build:clean   # 清理 packages/* 与 plugins/* 的 dist、tsconfig.tsbuildinfo 与根 *.tsbuildinfo（支持 --dry-run）
pnpm run build
pnpm run typecheck
pnpm run lint
pnpm run format:check
pnpm test
pnpm run test:ui
pnpm run conformance
pnpm run server:check  # 通过 tsx 校验源码；node packages/server/dist/cli.js --check 校验已构建 dist

# 容器 Python 锁文件（修改 pyproject.toml 时）
uv lock --check

# Web 应用（源码在 apps/web/，pnpm workspace 项目 @coworker/web）与 DSH IM 插件
pnpm run web:test
pnpm run web:build
pnpm run dsh:build
git status --short -- packages/server/public
```

## Pull request

- 每个 pull request 只包含一个逻辑改动。
- 行为变更需要新增或更新测试。
- 命令、配置或公开行为发生变化时，更新 README 或示例。
- `docs/` 中的成对文档使用 `<name>.md` 表示中文、`<name>.en.md` 表示英文；根目录的 `CONTRIBUTING.md`、`SECURITY.md` 及其 `.en.md` companion 也使用相同约定。修改时同时更新两个版本，并保持命令、配置名和产品术语一致。
- 用户可见的运行时文本（工具、API 响应、信道输出、运行时提示与模型 prompt 中由 Coworker 拥有的文案）不新增硬编码自然语言字符串。跨插件共享的核心领域文案放在 `packages/i18n/catalogs/<locale>/` 的 TOML catalog 中并通过 `tr("catalog.key", ...)` 调用；插件自有文案放在插件包内：`plugins/<slug>/locales/{zh-CN,en}.json` 仅承载声明式配置与浏览器界面词条，`plugins/<slug>/locales/runtime.{zh-CN,en}.json` 仅承载 Node 侧运行时词条（API 错误、诊断/通知、工具 schema 与返回值），且严禁被 `src/web/` 导入。插件 Node 侧通过 `createPluginTranslator(namespace, fallbackDictionaries)` 读取文案（遵循 `currentLocale()` / `withLocale()`），并在 `apply()` 中通过 `ctx.i18n?.register(...)` 注册到 `I18N_SERVICE`（在 `manifest.optionalRequires` 中声明 `I18N_SERVICE.id`），宿主停用或重载时自动撤销；未挂载 Host 的纯单元测试回退到随包字典。所有 locale（`en`、`zh-CN`）的语义 key 与 `{{placeholder}}` 集合必须一致，不翻译协议名、ID、枚举值、时间戳、文件路径、用户内容或第三方原文。用户可见行为变更应覆盖双语输出测试；改动后需执行 `pnpm run build` 重新生成 `packages/i18n/dist/catalogs.json`，并运行 `pnpm test packages/i18n/test/i18n.test.ts scripts/test/pluginI18n.test.ts`。
- 用户资产本地化使用 companion 文件（`SKILL.en.md`、`PALACE.en.md`、`MODE.en.md`）；只覆盖约定的 prose 字段，稳定元数据保留在原文件。
- Identity prose 与 `data/thinking.md` 都是模型自己维护的运行时状态，不使用本地化 companion。
- 普通 pull request 不修改 `CHANGELOG.md`。发布自动化在保留手写 `Unreleased` 说明的同时生成下一版本段落；这些说明只在专门的发布准备或 changelog 维护工作中更新。Commit 和 pull request 标题应使用清晰的 conventional 格式，并准确描述用户可见的结果。
- 涉及发送给模型的 prompt 改动（包括主线、精灵、泡泡或后台流程的 system prompt 模板与段落、工具 schema 描述、运行时注入消息与工具返回提示，以及拼装顺序、触发条件或上下文预算/截断规则）时，必须在 pull request 描述中写清：影响的调用链路与注入位置、新增或变更后的具体内容（或渲染前后对比，含 `{{placeholder}}` 说明与 `zh-CN`/`en` 双语语义对齐情况）、生效与拼装规则，以及预期模型行为变化和潜在影响（如 token 开销、prompt cache 前缀稳定性或信任边界）；纯拼写、标点或排版修正且无语义与规则变更时，简要注明即可。
- 明确说明迁移、兼容性破坏、安全影响以及未能运行的检查。

提交贡献即表示你同意按仓库的 MIT License 授权该贡献。
