# CoWorker 共享 UI

中文 · [English](ui.en.md)

Web 管理台和 DSH 插件从 `@coworker/ui/primitives` 导入按钮和选择控件，从 `@coworker/ui/patterns` 导入页头、设置卡片和字段行。页面负责业务状态、API 请求和本地化文案。共享组件通过属性接收标签、提示和事件。

## 主题与浮层

Web 使用自身的颜色偏好和语义 Token。插件通过 `dsh-host.css` 继承宿主的主题、字号和发丝线。普通控件使用六档圆角（4、8、12、16、20、28 px）及语义色。布局可以随容器调整，粗指针下保留足够的操作面积。

页面通过 `PortalProvider` 提供浮层挂载点。插件的挂载点跟随 slot 一起卸载。原生 `dialog` 内的浮层挂载到弹窗中，保持它在顶层并允许键盘聚焦。

- `Tooltip` 补充图标按钮的提示，触发器仍需提供无障碍名称。`HoverCard` 用于预览只读详情，支持鼠标悬停和按钮激活，也能通过 Escape 关闭。
- 在挂载点内使用 `ToastProvider`，调用 `useToast` 发布短暂的成功反馈。错误和需要用户处理的信息放在相关控件旁边。

## 选择控件

- 有限单选使用 `Select`。将选项作为数据传入。长列表可以通过 `search` 属性提供应用本地化的搜索文案。
- `name` 将实际值写入 `FormData`，`required` 参与原生表单校验。禁用项可以显示当前状态并从键盘浏览中跳过。操作完成后通过 `triggerRef` 恢复焦点。
- 允许填写任意模型 ID 的选择框保留可编辑输入。需要多选的邀请和提及使用复选框组。

## 设置与消息

- `PageHeader`、`SettingsSection` 和 `SettingsRow` 定义页头、表面和字段布局。`StickyActionBar` 接收保存和取消按钮的属性，保留原有表单提交行为。
- `CopyableField` 提供可选中的只读值和复制操作。调用方负责剪贴板访问和反馈。`DangerZone` 将高风险操作放在独立区域，`ConfirmDialog` 默认聚焦取消按钮，可以在操作进行时禁用操作和 Escape。
- `ChatComposer`、`ChatMessageText` 和 `TimelineFeed` 共享输入、文本展示和具名日志滚动区。草稿、发送重试、提及与已读状态由所属页面管理。
- `Switch` 保留原生复选框的表单行为。`SegmentedControl` 用原生单选按钮表示同一组中的有限选项。`CodeEditorField` 接收受控文本和由页面提供的行数摘要。
- `DataTable` 用原生表格呈现结构化行，支持行表头和排序标记。页面负责排序和数据获取。表格横向溢出时，键盘用户可以聚焦并滚动表格区域。

## 验证

```bash
pnpm test packages/ui/test packages/dsh-plugin/test/select-controls.browser.test.ts
npm --prefix web test
npm --prefix web run build
pnpm --dir packages/dsh-plugin run build
```

浏览器回归使用已安装的 Chromium 和与宿主兼容的 React 18，覆盖选择控件、原生开关、浮层、窄屏表格和通话栏。样式守卫覆盖共享组件、DSH 客户端 CSS Modules 和全部 Web 样式表。配色定义、图表刻度和装饰形状的例外按声明记录。发布构建从共享包复制完整的第三方许可。
