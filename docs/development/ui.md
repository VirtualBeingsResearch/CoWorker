# CoWorker 共享 UI

中文 · [English](ui.en.md)

Web 管理台和 DSH 插件从 `@coworker/ui/primitives` 导入按钮和选择控件，从 `@coworker/ui/patterns` 导入页头、设置卡片和字段行。页面负责业务状态、API 请求和本地化文案。共享组件通过属性接收标签、提示和事件。

## 主题与浮层

Web 使用自身的颜色偏好和语义 Token。插件通过 `dsh-host.css` 继承宿主的主题、字号和发丝线。普通控件使用六档圆角（4、8、12、16、20、28 px）及语义色。布局可以随容器调整，粗指针下保留足够的操作面积。

页面通过 `PortalProvider` 提供浮层挂载点。插件的挂载点跟随 slot 一起卸载。原生 `dialog` 内的浮层挂载到弹窗中，保持它在顶层并允许键盘聚焦。

- 图标按钮使用带无障碍名称的 `IconButton`，再用 `Tooltip` 提供可见提示；触屏点按现在也能开合提示。`HoverCard` 用于只读详情预览，支持悬停或按钮激活，并可用 Escape 关闭。
- `Menu` 和选择列表使用 `MenuSurface` 的材质。在会话列表中，菜单在当前行内展开并随列表滚动；传入 `container` 和 `anchor` 则悬浮在触发器旁并穿过裁剪容器，宽度跟随触发器但至少 176px，避免短标签在对勾与内边距旁换行。Esc 关闭后由调用方把焦点还给触发器，Tab 关闭时浏览器已移焦，不要再抢回焦点；在菜单和触发器之外按下指针或移入焦点也以 `outside` 关闭，同样不抢回焦点。方向键在可用行之间移动并跳过禁用行。
- 在挂载点内使用 `ToastProvider`，调用 `useToast` 发布短暂的成功反馈：队列最多三条并逐条重播；带 `anchor` 的提示悬浮在触发器旁，其余出现在底部视口。错误和需要用户处理的信息放在相关控件旁边。

## 选择控件

- 有限单选使用 `Select`。将选项作为数据传入。菜单宽度跟随触发器，普通菜单至少 176px、搜索菜单至少 224px，短标签不会被选中对勾挤到第二行。选中项以对勾标记、不铺选中底色，悬停与键盘光标独立于选中项。菜单打开期间触发器保留打开态指示（accent 描边加半透明光环），指针操作也不例外；指针模态仍然不画普通焦点指示。长列表可以通过 `search` 属性提供应用本地化的搜索文案：Esc 先清空查询再关闭，关闭状态下触发器仍支持按字母跳转。
- `name` 将实际值写入 `FormData`，`required` 参与原生表单校验。禁用项可以显示当前状态并从键盘浏览中跳过。操作完成后通过 `triggerRef` 恢复焦点。
- 任意模型 ID 等自由文本使用 `EditableCombobox`，推荐列表与选择菜单共用 176px 宽度下限。调用方提供展开按钮和空状态的文案。需要多选的邀请和提及使用复选框组。
- `SegmentedTabs` 关联标签与面板，支持方向键、Home 和 End，可选择切换焦点时自动激活，或由 Enter 和 Space 激活。传入 `className` 与默认样式叠加；默认值全部为零特异性，页面按普通写法覆盖即可，选中的按钮还带 `active` 类。
- `SearchField` 保留输入法组合中的文字，在组合结束后更新搜索结果；组合进行中不显示清除按钮，装饰态也没有原生的清除标记。`FilterBar` 与 `Pill` 通过按下状态表示筛选选项，`FilterBar` 自带可换行、8px 间距的布局，`Tag` 用于只读标签。

## 设置与消息

- `PageHeader`、`SettingsSection` 和 `SettingsRow` 定义页头、表面和字段布局。`SettingsRow` 渲染为 `div`（label 不嵌套），通过 `htmlFor` 或自动注入的 id 与 `aria-labelledby` 关联单个控件子元素。`StickyActionBar` 接收保存和取消按钮的属性，保留原有表单提交行为。
- `CopyableField` 提供可选中的只读值和复制操作。调用方负责剪贴板访问和反馈。`DangerZone` 将高风险操作放在独立区域，`ConfirmDialog` 默认聚焦取消按钮，可以在操作进行时禁用操作和 Escape。
- `ChatComposer`、`InlineRichEditor`、`ChatMessageContent`、`MessageBubble`、`AttachmentStrip`、`TimelineFeed` 与 `JumpToBottomButton` 共享聊天输入、消息展示、附件和具名滚动区。`ChatComposer` 内置基于 Lexical 核心（`lexical`、`@lexical/plain-text`、`@lexical/history`，不引入 `@lexical/react` 以同时兼容 React 18/19）的行内原子芯片编辑内核，支持 `@提及` 等触发补全浮层（`MenuSurface`）、自动增高、统一 `Enter` / `Ctrl/Cmd+Enter` 发送快捷键与组合态守卫、拖放与粘贴附件；`ComposerDocument` 承载结构化文本与行内芯片，供各页面按会话隔离并持久化草稿。`MessageBubble` 经 `ChatMessageContent`（底层基于 `marked` 词法 AST 与 `katex` 原生 MathML 渲染，零原始 HTML、免外部字体文件）渲染完整安全 Markdown（标题、围栏代码块与一键复制、列表/任务列表、嵌套引用、表格、白名单链接、LaTeX 行内/块级公式、双向文本方向）和行内提及芯片高亮，同时复用于 Web 个人资料 README 预览，并提供一键复制消息；`useStickyMessageScroll` 与 `JumpToBottomButton` 在三端统一贴底跟随和上翻保护。
- `AttachmentPicker` 提供隐藏文件输入与触发按钮，按 `maxCount` 和当前数量截断超额选择并保持列表键稳定。`AttachmentChip` 渲染一张附件卡片：扩展名徽章、单行省略的文件名、人性化体积，`actions` 可追加移除或下载等操作，原生 `li` 属性（如 `data-oversize`）透传。`PendingAttachments` 把每个待发附件渲染为该卡片并附图标移除按钮；超过 `maxBytes` 的条目以危险色单独高亮，`hasOversizeAttachments` 让页面与提示共用同一判定。待发列表、上传流程与本地化文案由页面管理。
- `FileInput` 用隐藏的原生输入保持 `name`、`accept`、`required` 与 FormData 行为，通过触发按钮选择文件并显示已选文件名。以编程方式重置表单时，重新挂载该字段以清空显示。
- `KeyValueList` 用原生描述列表关联字段名与字段值，支持对齐行和卡片布局。
- `MasterDetailLayout` 提供双栏网格与可收缩列。页面负责断点、滚动与窄屏返回。`DisclosureRow` 使用原生折叠交互。`CodeSurface` 展示可选中文本，`JsonTree` 支持按需展开 JSON 分支。内容溢出时，这两个组件提供可用键盘聚焦的具名滚动区。
- `Switch` 保留原生复选框的表单行为。`SegmentedControl` 用原生单选按钮表示同一组中的有限选项。`CodeEditorField` 接收受控文本和由页面提供的行数摘要。
- `DataList` 将人物、精灵等目录呈现为具名的原生列表。调用方提供稳定的条目 ID，并决定每行使用按钮、链接或纯文本。
- `DataTable` 用原生表格呈现结构化行，支持行表头和排序标记。页面负责排序和数据获取。表格横向溢出时，键盘用户可以聚焦并滚动表格区域。

## 组件实现约束

- 先用 CSS 表达布局。只有浮层避让和按实际溢出添加键盘入口等需要读取像素，放在专用 Hook 中处理。
- 在渲染中计算可派生状态。跨组件共享的表单草稿由共同的所有者维护，列表使用在载入或新增时确定的稳定 ID。
- 组件守卫会检查 effect 中的直接布局读取、同步调用常见父层状态 setter、挂载时回填草稿，以及渲染时声明的具名子组件。通过辅助函数间接写入的状态和列表键的业务稳定性仍需代码审查。
- 处理 Enter 和 Escape 时使用组合态守卫。焦点指示使用共享 Token：控件描边转 accent 色并叠加半透明光环，Web 安装输入模态监听，DSH 直接使用宿主的模态属性。

## 状态页魔方

状态页左侧的三阶魔方用 CSS 3D 绕两个轴缓慢地持续旋转，逐一露出六个面，同时随机挑选一层转动 90 度。贴片颜色始终跟随方块。开启系统的「减少动态效果」时，页面用每秒 8 帧的彩色 ASCII 字符画演绎相同的双轴旋转和随机转层。切到运行日志或后台标签页时暂停。

## 组件演示站

`npm --prefix web run demo` 启动开发服务器并打开 `http://localhost:5173/ui.html`，集中展示 `@coworker/ui` 的全部导出。页面可在 Web 与 DSH 主题、浅色与深色、中英文之间切换；DSH 主题提供「宿主 Token」（从 deepseek-harness `ui-theme` 转录的真实 `--dsw-*` 调色板与宿主机制）和「系统回退」（与浏览器测试一致的语义系统色）两档。偏好通过 URL 参数保存，方便分享定位到具体主题与分节。

演示站仅用于开发，`ui.html` 不进入 `vite build` 的入口列表，正式构建产物 `packages/server/public` 不受影响；演示代码也不得被产品入口引用。`pnpm test packages/ui/test/ui-demo.test.ts` 强制新增的运行时导出同步补充演示，并检查装配所需的 `PortalProvider`、`ToastProvider` 与输入模态监听仍然存在。

## 验证

```bash
pnpm test packages/ui/test packages/dsh-plugin/test/select-controls.browser.test.ts
npm --prefix web test
npm --prefix web run build
pnpm --dir packages/dsh-plugin run build
```

样式与覆盖守卫（`invariants.test.ts`、`component-boundaries.test.ts`、`ui-demo.test.ts`）同样约束演示站源码。

DSH `0.3` 宿主通过 `@deepseek-ai/dsh-client-ui-react` 向浏览器模块表提供 **React 19**（含 `react`、`react/jsx-runtime`、`react-dom`、`react-dom/client` 和 `@tanstack/react-virtual`），与 Web 管理台（`web/`）一致。当前工作区内的浏览器回归使用已安装的 Chromium 和 `@coworker/ui` 的 React 18 开发依赖（`peerDependencies` 同时兼容 React 18 与 19），覆盖选择控件、原生开关、浮层、窄屏表格和通话栏。样式守卫覆盖共享组件、DSH 客户端 CSS Modules 和全部 Web 样式表。配色定义、图表刻度和装饰形状的例外按声明记录。发布构建从共享包复制完整的第三方许可。
