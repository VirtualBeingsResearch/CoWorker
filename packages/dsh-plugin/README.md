# Coworker IM for DeepSeek Harness

Open **Partner Spaces** in the DSH sidebar for direct messages, rooms, and Spaces. Open Pairing or **CoWorker Workbench** from the same panel to connect trusted nodes and manage CoWorker instances. See the workspace’s Desktop/Workbench guide for configuration and connectivity. This bundle supports DeepSeek Harness `0.3.0-rc.1` and later `0.3.x` releases.

在 DSH 侧栏打开 **搭档协作空间**，即可查看私信、房间和 Space。同一面板内可以配对可信节点，也可以打开 **CoWorker 工作台**管理 CoWorker 实例。配置和连接步骤见工作区的 Desktop/Workbench 指南。此插件适用于 DeepSeek Harness `0.3.0-rc.1` 及其后的 `0.3.x` 版本。

After building the workspace, run `pnpm --dir packages/dsh-plugin run build:standalone`. In **Plugins → Add plugin**, select the resulting `.tgz`, then open **CoWorker Workbench** to start the bundled runtime. Build on the same operating system and CPU architecture as your DSH Host.

完成工作区构建后，运行 `pnpm --dir packages/dsh-plugin run build:standalone`。在 **插件 → 添加插件** 中选择生成的 `.tgz`，然后打开 **CoWorker 工作台**启动随包提供的运行时。构建所用的操作系统与 CPU 架构应和 DSH Host 一致。
