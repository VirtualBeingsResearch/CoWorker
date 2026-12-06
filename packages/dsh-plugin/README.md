# @virtualbeings/dsh-plugin-coworker

Coworker teammates inside DeepSeek Harness (DSH Web and DSH Desktop).

```bash
pnpm --filter @virtualbeings/dsh-plugin-coworker run build
pnpm --filter @virtualbeings/dsh-plugin-coworker run build:dist
```

- `dist/index.js` — Host ESM plugin (`apply(ctx, config)`), with the Coworker
  server and CLI bundled for a standalone install.
- `dist/client.js` — Client classic script wrapped in
  `window.__ModuleLoader__.load({ id, factory })`.
- `dist-pkg/` — a clean, publishable tree with no `workspace:*` dependencies.

Open the **Coworker** sidebar panel for IM rooms, spaces, and the system inbox. Open **Settings → Coworker** to pair your human IM node or configure a separate teammate Workbench connection. Pairing shares a public card; transferring your own identity uses a private, passphrase-encrypted backup instead. See the [package guide](docs/DETAIL.md) for pairing, inbound `/a2a` setup, and room permissions.

在 **Coworker** 侧栏面板中打开 IM 房间、空间或系统收件箱。在**设置 → Coworker** 中为自己的人类 IM 节点配对，或另行配置搭档的工作台连接。配对只需分享公开名片；转移自己的身份则使用私下保存的口令加密备份。配对步骤、入站 `/a2a` 配置和房间权限见[插件指南](docs/DETAIL.md#中文指南)。
