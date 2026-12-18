# CoWorker 共享 UI

中文 · [English](ui.en.md)

## 架构分层与依赖

- **L1 基础原语与通用模式（`@coworker/ui/primitives`、`@coworker/ui/patterns`、共享图标与 Hooks）**：零业务概念、零领域 DTO、零内置文案（文案经 props 传入），运行时导出全部纳入组件演示站（`ui-demo`）。`primitives` 与 `hooks` 不反向依赖 `patterns`。
- **L2 领域视图子路径（按子路径导出，不从顶层 `@coworker/ui` re-export）**：当前包含 `@coworker/ui/platform`、`@coworker/ui/collab-editor`、`@coworker/ui/im`、`@coworker/ui/voice`、`@coworker/ui/node-admin`，组合 L1 组件、自身纯 ViewModel 类型和必要的前端内核。各 L2 子路径之间禁止横向硬依赖：跨模块嵌套经插槽（如编辑器插槽、通话条插槽）注入，跨面板跳转经宿主回调完成。
- **L3 宿主薄壳（`web/`、`packages/platform-ui`、`packages/dsh-plugin`）**：只承担路由、认证与会话、网络/协议传输（`PlatformClient`、DSH RPC、WebRTC 状态机）、宿主生命周期、主题/浮层挂载与本地化 catalog 加载，通过 Adapter、Props 和 Context 向共享组件注入数据、动作与翻译函数。
- **零工作区依赖与依赖倒置**：整个 `packages/ui`（涵盖 L1 与所有 L2 子路径）不导入 `@coworker/platform-core`、`@virtualbeings/im-proto`、`@coworker/i18n` 等其他工作区包，也不持有模块级可变国际化单例。前后端同构的文档 Schema、块插件与协同连接工厂由所属薄壳经 props 注入；协议 DTO 使用结构兼容的纯 ViewModel 类型承接。
- **重依赖隔离**：协同富文本编辑器等重型前端依赖隔离在独立子路径下，配合 `sideEffects: ["**/*.css"]` 保证未引用该子路径的宿主产物不混入无关代码、样式或三方许可声明。
- **宿主注入契约**：文案通过 `I18nProvider`、`useTr` 与 `useI18n` 注入，不在共享包中持有语言单例；平台界面通过 `SurfaceContextProvider` 提供 `SurfaceValue`，并由宿主装配 `renderCollabEditor`、`renderDocumentTitle` 与 `callBar` 插槽；协同编辑器通过 `CollabEditorRuntime` 接收 schema、块插件、URI 解析与连接工厂。IM、语音与节点治理只依赖结构兼容的 ViewModel 和回调，网络、RPC、WebRTC 状态机与本地目录仍归属宿主薄壳。
- **构建与许可声明**：`web`、`platform-ui` 与 `dsh-plugin` 的三方许可声明由各自构建脚本按实际 bundle metafile/module graph 生成；宿主构建禁止混入未引用子路径的重型依赖。

## 设计归约原则

- **优先下沉纯净组件**：拆解平台与 DSH 界面时，通用结构（如头像、骨架屏、看板、评论线程、决策审批卡、状态横幅、分步与令牌交换、导航树、资料卡、通话控制条、编辑器外框）优先抽象为无业务语义的 L1 原语或模式，而非整体封装成业务黑盒。
- **强流程页面同样拆解归约**：提案审批、房间邀请与迁移确认、工作台协同审批、节点配对、跨 Host 授权码、托管卸任倒计时、空间导入等强业务流程页，均按共同交互形态归约为标准模式组合（如决策卡、Diff 视图、分步/令牌交换、状态横幅、批量操作条），由薄壳注入具体步骤、文案与动作。
- **把“拆不干净”视作设计坏味道**：页面无法用标准原语与通用模式拼装、不得不手写私有控件或定制 CSS 时，先审视交互设计本身是否需要归约统一，而不是在宿主薄壳中堆积特例样式或重复原语。宿主薄壳的终态目标是趋近零私有组件样式与零手搓基础控件。
- **样式与运行时底座**：共享组件与页面统一使用 CSS Modules 与 `--cw-*` 语义 Token，`web.css` 与 `dsh-host.css` 暴露同一套语义别名；宿主入口统一挂载 `PortalProvider`、`ToastProvider` 与输入模态监听，不保留按端分叉的控件变体或自造浮层容器。node-admin 的治理、配对、身份备份、中继、路由与工作台样式由自身 CSS Modules 持有，可独立渲染，不依赖 IM 的 scope；voice 在房间页的布局通过公开的 `placement` prop 与自身样式响应。图标统一使用无后缀的共享命名（平台 24 网格与 DSH 16 网格的专用图标都在同一命名体系中）。平台样式已按区域拆为 shell、catalog、marks、states、page、forms、search、cards、chat、board、editor、markdown、migration、accounts、onboarding、workitem 等独立模块；[platform.module.css](../../packages/ui/src/platform/platform.module.css) 只保留共享布局核心和与容器查询耦合的规则（约 1,300 行）。platform 的根作用域是 `data-pw-root` 属性，视图控件统一走共享 Button、Input、Textarea、Checkbox、Radio、Select 等原语；除 editor 共享的 `pw-title`、`pw-title-input`、`pw-editor-tools` 类之外，platform 不再用 `:global` 选择器作用域。IM 与 voice 的布局样式也由各自的 CSS Modules 解析，不再包含 `:global` 选择器。

## 交互契约

- **反馈分级**：短暂成功走 `Toast`，需用户修正的错误在控件或表单旁就地提示（不丢失已填输入），页面级故障给出状态卡与重试入口。
- **高风险确认**：不可逆操作走统一确认弹窗——默认聚焦取消按钮；`action` 返回 Promise 时确认态保持到 Promise settle，期间锁定确认、取消与 `Esc`，结束时关闭并把焦点还给触发按钮。
- **异步态区分**：区分首次加载、后台刷新（不闪白屏）、真正空态（带引导动作）与筛选无结果（可一键清空筛选）。
- **键盘、焦点与 IME**：`Enter`/`Esc` 等快捷键统一过输入法组合态守卫；可取消或可收起的交互必须响应 `Esc`（由当前组件自行决定关闭粒度），关闭后焦点归还触发器。
- **脏态与草稿**：表单脏态统一由保存条承接（提交失败保留草稿），输入草稿按目标隔离。

## 组件演示站

`npm --prefix web run demo` 启动开发服务器并打开 `http://localhost:5173/ui.html`，集中展示 `@coworker/ui` 的 L1 导出，支持在 Web 与 DSH 主题、浅色与深色、中英文之间切换。演示站仅用于开发，不进入 `vite build` 产物。

## 验证

```bash
pnpm test packages/ui/test packages/dsh-plugin/test/select-controls.browser.test.ts
pnpm test packages/platform-ui/test --exclude '**/*.browser.test.ts'
PLATFORM_UI_BROWSER_REQUIRED=1 pnpm test packages/platform-ui/test/browser
npm --prefix web test
npm --prefix web run build
pnpm --dir packages/dsh-plugin run build
```

样式、组件边界、演示站覆盖与 React 19 约束分别由 `packages/ui/test/{invariants,component-boundaries,ui-demo}.test.ts` 与 `scripts/test/react19.test.ts` 自动守卫。
