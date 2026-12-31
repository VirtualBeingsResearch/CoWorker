# CoWorker 共享 UI

中文 · [English](ui.en.md)

[← 返回开发与协作](README.md)

## 架构分层与依赖

- **L1 基础原语与通用模式（`@coworker/ui/primitives`、`@coworker/ui/patterns`、共享图标与 Hooks）**：零业务概念、零领域 DTO、零内置文案（文案经 props 传入），运行时导出全部纳入组件演示站（`ui-demo`）。`primitives` 与 `hooks` 不反向依赖 `patterns`。
  - 富文本输入框 `InlineRichEditor` 基于轻量的 **TipTap / ProseMirror**（仅依赖 `@tiptap/core` 与 `@tiptap/pm`，不引入 Lexical、StarterKit、Yjs 或 Hocuspocus），与后续协同文档编辑器保持统一底座。
- **L2 领域视图子路径（按子路径导出，不从顶层 `@coworker/ui` re-export）**：当前阶段包含 `@coworker/ui/im`（私聊、房间、空间、线程、附件、搜索、系统收件箱）与 `@coworker/ui/node-admin`（节点配对、身份备份/恢复、基础设施中继、多跳路由、托管房间治理），组合 L1 组件与自身纯 ViewModel 类型。各 L2 子路径之间禁止横向硬依赖。
- **L3 宿主薄壳（`apps/web/`、`packages/dsh-plugin`）**：只承担路由、认证与会话、网络/RPC 传输、宿主生命周期、主题/浮层挂载与本地化 catalog 加载，通过 Adapter、Props 和 Context 向共享组件注入数据、动作与翻译函数。`apps/web/` 禁止导入 `@coworker/ui/im`、`@coworker/ui/node-admin` 等 L2 领域子路径；相关视图由对应业务插件（例如 `plugins/im/src/web/`）打入自身 `dist/web/` 产物中按需动态加载。
- **W3C Import Map L1 共享子集**：`apps/web` 与动态加载的 Tier 2 插件仅通过 Import Map 共享 `react`、`react-dom`、`react-dom/client`、`react/jsx-runtime`、`@coworker/web-contracts` 及 `@coworker/ui/{primitives,patterns,icons,portal,keyboard-composition,input-modality,i18n}`（唯一真源：`packages/web-contracts/src/sharedModules.ts`）；L2 领域子路径严禁进入宿主 Import Map。`@coworker/plugin-build` 在构建插件时会自动把 L2 内部对上述 L1 入口的相对导入重写为外部 Import Map 说明符，保证 Toast、Confirm 与 Portal 单例跨边界一致。
- **零工作区依赖与依赖倒置**：整个 `packages/ui` 不导入 `@virtualbeings/im-proto`、`@coworker/i18n` 等其他工作区包，也不持有模块级可变国际化单例；协议 DTO 使用结构兼容的纯 ViewModel 类型承接。
- **按需隔离与三方许可声明**：`packages/ui` 声明 `sideEffects: ["**/*.css"]`，确保宿主构建不混入未引用子路径的代码、样式或依赖。`apps/web`（`packages/server/public/THIRD_PARTY_NOTICES.md`）、`packages/dsh-plugin`（`packages/dsh-plugin/dist/THIRD_PARTY_NOTICES.md`）与每个带前端产物的插件（`plugins/*/dist/web/THIRD_PARTY_NOTICES.md`）的三方许可声明由各自构建脚本按实际打包产物生成。

## 设计归约与样式底座

- **优先下沉纯净组件**：拆解界面时，通用结构（如头像、空状态、确认弹窗、状态横幅、消息列表、输入框、选择器、分步操作、表单保存栏与声明式配置表单 `SchemaForm` / `SettingsPage` / `SettingsCard` / `SettingsOverrideStrip`）优先抽象为无业务语义的 L1 原语或模式，而非在宿主薄壳中手写私有控件或重复样式；新增 L1 运行时导出须同步补充 `ui-demo` 演示节。
- **统一 Token 与作用域**：共享组件与页面统一使用 CSS Modules 与 `--cw-*` 语义 Token，`web.css` 与 `dsh-host.css` 暴露同一套语义别名；宿主入口统一挂载 `PortalProvider`、`ToastProvider` 与输入模态监听。`@coworker/ui/im`、`@coworker/ui/node-admin` 与全部 `plugins/*/src/web/**/*.module.css` 各自持有独立 CSS Modules（严禁非 `.module.css` 样式表、零重复声明、零 `:global(` 作用域规则），并统一纳入 `packages/ui/test/invariants.test.ts` 审计。

## 交互契约

- **反馈分级**：瞬时成功使用 `Toast`；可修正的校验或提交错误内联展示在控件或表单旁，不清空用户输入；页面级失败展示带重试动作的状态卡。
- **弹窗家族**：`Modal` 是挂载即开的原生 `<dialog>` 顶层壳；`Dialog`（sm/md/lg）提供固定头部、独立滚动正文与固定页脚；`Drawer`（start/end 贴边、sm/md/lg）为满高侧栏，内部浮层自动挂入抽屉自身。两者均提供 `closeLabel`、`busy`（锁定 Esc/遮罩/关闭按钮）与 `dismissOnBackdrop`。原生 `<dialog>` 顶层栈保证弹窗内再开弹窗时 `Esc` 只关闭最顶层。
- **高风险确认**：不可逆操作统一走 `ConfirmDialog`（`tone` 选 danger/primary，`confirmInput` 要求输入匹配词后才解锁），默认焦点落在“取消”按钮；`busy` 锁定全部退出路径。命令式场景挂载 `ConfirmProvider` 后使用 `useConfirm()`：异步 `onConfirm` 失败时弹窗保持打开并内联显示格式化错误，可重试或取消；所有自然语言文案由宿主通过 `defaults` 注入。由于历史栈守护已迁移到自定义弹窗，禁止再使用原生 `confirm()`。
- **浮层选型**：只读短提示用 `Tooltip`/`HoverCard`；单动作集合用 `Menu`；表单、选择器、小型编辑器等交互面板用锚定 `Popover`（面板内部的 `Select`/`Menu` 自动挂入面板，`Esc` 只关闭面板本身）。
- **表单字段与声明式配置**：`Field` 支持 `required`（视觉星号并透传控件）与 `error`（`role="alert"` 内联文案，自动接入 `aria-invalid`/`aria-describedby`）；密钥/令牌输入统一用 `SecretInput`（内置显隐切换与清空动作）。Tier 1 插件声明式配置统一由 `SchemaForm` 渲染（支持 `string`、`number`、`integer`、`boolean`、`select`、`secret`、`string_list`、`json`、`visibleWhen` 条件显隐、`hotReload` 标签与 `SettingsOverrideStrip` 环境变量覆盖提示），全部文案由宿主或插件字典注入。
- **数据项形态**：`Tag` 只做只读标注（可选 `pill` 形态与前置状态点）；`Pill` 是持久化按压筛选；`Chip` 是带移除/动作的紧凑数据项；多值录入用 `TagInput`（回车经 IME 保护、自动去重、`validate` 钩子）。复制类按钮统一 `CopyButton`（含已复制/失败态与拉取型 `value`）。
- **数据展示**：页内多视图切换用 `Tabs`/`TabPanel`（下划线或 compact 形态，与 `SegmentedTabs` 相同的键盘模型）；确定性进度用 `ProgressBar`；列表分页/加载更多用 `Pagination`；`DataTable` 支持排序表头按钮、选中行高亮与骨架加载行。
- **异步状态区分**：明确区分首次加载、后台刷新（不闪白）、真实空态（带主操作）与筛选空态（带清除筛选操作）。
- **键盘、焦点与输入法**：`Enter`、`Esc` 等快捷键经过输入法合成保护（IME composition guard）；可关闭/取消的浮层响应 `Esc` 并在关闭时将焦点归还触发源。
- **脏状态与草稿**：未保存的表单改动交由共享保存栏管理（失败时保留草稿），聊天输入草稿按目标会话隔离；管理端历史栈写入必须经 `apps/web/src/admin/adminHistory.ts`（`pushAdminHistory`/`replaceAdminHistory`），保证未保存离开拦截可以在不产生重复历史条目的前提下回弹。

## 组件演示站

`pnpm run web:demo` 启动开发服务器并打开 `http://localhost:5173/ui.html`，展示 `@coworker/ui` 的 L1 运行时导出，支持切换 Web/DSH 主题、浅色/深色模式与中英文。演示站仅用于本地开发，不包含在 `vite build` 生产产物中。`pnpm run web:dev` 启动常规 Web 管理端开发服务。

## 验证命令

```bash
pnpm run test:ui
COWORKER_BROWSER_TEST_REQUIRED=1 pnpm test packages/ui/test/browser packages/dsh-plugin/test/select-controls.browser.test.ts packages/dsh-plugin/test/slot-layout.browser.test.ts packages/dsh-plugin/test/message-scroll.browser.test.ts packages/dsh-plugin/test/status-home.browser.test.ts
pnpm run web:test
pnpm run web:build
pnpm run dsh:build
```

`COWORKER_BROWSER_TEST_REQUIRED=1` 会在缺少 Chromium 时让浏览器用例直接失败而不是跳过；Web 端浏览器用例同时接受 `WEB_BROWSER_TEST_REQUIRED=1`。样式不变量、组件边界、演示站覆盖率与 React 19 一致性由 `packages/ui/test/{invariants,component-boundaries,ui-demo}.test.ts` 与 `scripts/test/react19.test.ts` 自动守卫。
