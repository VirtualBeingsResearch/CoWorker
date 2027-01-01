# 全栈外部插件示例（`examples/fullstack-plugin`）

中文 · [English](README.en.md)

这是一个**位于 CoWorker 工作区之外**的独立外部全栈插件模板，零修改 `apps/web`、零重编宿主 SPA 即可同时演示三种前端扩展形态：

1. **Tier 1 · 声明式配置表单**：向 `server:web.ui` 贡献 `declarativeConfig`（读写 `plugins.config.local:fullstack-example`），包含字符串、下拉、布尔条件显示（`visibleWhen`）与脱敏密钥字段（`secret`）。
2. **Tier 2 · 嵌入式动态 ESM（双表面）**：通过 `@coworker/plugin-build` 编译 `src/web/index.tsx` 到 `dist/web/`，复用宿主 W3C Import Map 单例（`react`、`@coworker/web-contracts`、`@coworker/ui` L1 子集），同时挂载管理中枢（`/admin/p/fullstack-example`、侧栏、⌘K 命令）与公开首页（顶栏链接、状态卡、ChatDock 工具栏）。
3. **Tier 3 · 独立整页应用（Standalone Page）**：在 `/p/fullstack-example` 托管独立 `standalone/index.html`、`styles.css` 与 `app.js`，并配置严格 CSP（无内联脚本与样式）。

## 目录结构

```text
examples/fullstack-plugin/
├── package.json              # 独立包清单（coworker.web.entry = src/web/index.tsx）
├── tsconfig.json             # Node 侧构建配置（输出 dist/index.js）
├── tsconfig.web.json         # Browser 侧类型检查配置
├── locales/
│   ├── zh-CN.json            # 浏览器/Tier 1 UI 字典（中英文 key 严格 100% 对齐）
│   ├── en.json
│   ├── runtime.zh-CN.json    # Node 运行时文案对（无运行时词条时可为空对象）
│   └── runtime.en.json
├── src/
│   ├── index.ts              # 默认导出 CoworkerPlugin 实例
│   ├── plugin.ts             # Node 侧：可选管理端点 + server:web.ui (Tier 1/2/3)
│   └── web/
│       ├── index.tsx         # 轻量注册入口（重页面用 React.lazy() 分包）
│       ├── AdminPage.tsx     # 管理页（Toast、脏状态守卫、配置镜像、管理 API）
│       ├── PublicWidgets.tsx # 公开面插槽组件
│       ├── fullstackExample.module.css # 仅 CSS Modules + --cw-* Token
│       ├── constants.ts
│       └── css.d.ts
├── standalone/               # Tier 3 独立整页静态资源
│   ├── index.html
│   ├── styles.css
│   └── app.js
└── test/
    └── webPlugin.test.ts     # 基于 @coworker/web-testing 的独立单测
```

## 对齐最新插件约定

- 本模板演示的是**仓库外独立外部插件**（`trustTier: 'local'`）；若要在本仓库新增**内置**业务插件，先运行 `pnpm plugin:new --slug <name> --tier <1|2> --category <category>` 生成工作区骨架，并按提示登记 `builtinAssembly.ts` 和 `docs/development/plugins.{md,en.md}` 索引。
- 服务端 manifest 声明 `target: 'node'`、分类与双语文案；浏览器入口声明 `target: 'browser'` 且 `manifest.version` 随发布版本同步（内置插件由 `version:check` 强制核对）。
- Tier 1 绑定统一使用 `{ mode: 'plugin_config', pluginId }`，UI 文案放在 `locales/{zh-CN,en}.json`，Node 运行时文案放在 `locales/runtime.{zh-CN,en}.json`，两组文件的中英文 key 必须对齐。

## 构建与测试

在已构建 CoWorker 工作区（先在仓库根目录执行 `pnpm run build`）的前提下：

```bash
cd examples/fullstack-plugin
pnpm install --ignore-workspace
pnpm run typecheck
pnpm run build
pnpm run test
```

`pnpm run build` 会先后执行：

1. `tsc -p tsconfig.json`：产出 `dist/index.js`（Node 侧插件入口）。
2. `coworker-plugin-build`：产出 `dist/web/`（含 `index.js`、`chunks/*`、`index.css`、`manifest.json`、`THIRD_PARTY_NOTICES.md`），并自动校验共享 Import Map 模块未被重复打包。

> 若将本目录复制到仓库之外，请将 `package.json` 中的 `link:../../packages/*` 替换为对应的发布包版本或经 `pnpm pack` 生成的 tarball 路径（`pnpm pack` 会自动重写内部 `workspace:*` 依赖），并将 `@types/react` 改回常规版本声明（如 `^19.3.4`）。

## 挂载到 CoWorker 服务端

外部本地插件与 CoWorker 进程同权限、与管理端 SPA 同源运行，默认关闭，必须显式双开关开启：

```bash
export COWORKER_ALLOW_EXTERNAL_PLUGINS=1
export PLUGINS__EXTERNAL='["/abs/path/to/examples/fullstack-plugin/dist/index.js"]'
```

或在环境变量开启 `COWORKER_ALLOW_EXTERNAL_PLUGINS=1`（或 `PLUGINS__ALLOW_EXTERNAL=true`）后，在管理员配置 `admin_config.json` 中仅写入白名单路径（`plugins.allow_external` 仅由环境变量控制）：

```json
{
  "plugins": {
    "external": ["/abs/path/to/examples/fullstack-plugin/dist/index.js"]
  }
}
```

启动服务后验证：

- 管理端 `设置 → 插件管理` 中可见 `local:fullstack-example`，并展示 `Tier 1 声明式`、`Tier 2 运行中`、`Tier 3 整页` 与 `admin` / `public` 表面标签；
- 管理端侧栏出现 **全栈示例**（`/admin/p/fullstack-example`），设置页出现 **全栈示例插件** 声明式表单；
- 公开首页 `/` 出现顶栏链接、正面状态卡与聊天工具栏标签；
- 访问 `/p/fullstack-example` 返回独立 HTML，且响应头携带严格的 `Content-Security-Policy`；
- 在插件管理页点击停用后，无需刷新页面，导航、卡片、样式与路由脏锁立即全部回收，旧资产 URL 立即返回 `404`。
