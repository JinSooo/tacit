<!-- source: hub/README.md @ 8889fbf345f287c24764716bedd7b5a6300b36fd -->

[English](README.md) | 简体中文

# Tacit 后台

Bun 后台负责接收文字记录、加密存储、全文搜索、整理调度，以及网页状态页与 AI 工具的 MCP 接口。它也接收[本机导入的图片、音频和视频](../docs/zh/importing-media.md)，原件单独加密。采集和系统权限由 Mac 端持有。完整请求格式与边界以 [接口契约](../docs/contracts.md) 为准。

需要常开服务器时，使用[快速部署](../docs/zh/server-deployment.md)或 [Docker Compose 文件](compose.yaml)。服务端只开放加密设备接口，配对一台管理电脑后就能在电脑上管理。

本机开发时，在仓库根目录运行以下命令。

```sh
bun hub/src/cli.ts serve
bun hub/src/cli.ts run-plugin browser -- bun plugins/browser/main.ts
```

这些命令默认使用真实用户数据目录；开发或测试请通过 `RA_DATA_DIR` 指定独立目录，并设置独立的 `RA_DB_KEY`。不要对正式数据运行实验性导入或删除。

- 本地模式下，管理、网页和本机 AI 接口仅监听 `127.0.0.1`。端口优先级为 `RA_PORT`、数据目录 `hub.json`、默认 `47823`。存在未过期的配对邀请或已配对设备时，另行开放加密的局域网设备端口（默认 `47824`，见 `docs/contracts.md` 6.3）。
- Mac 数据目录默认是 `~/Library/Application Support/tacit/`。旧 `record-anything` 目录用于迁移，环境变量仍使用 `RA_*` 前缀。未设置 `RA_DB_KEY` 时，通过 macOS 钥匙串读取数据库密钥；读取错误时不会覆盖已有密钥。
- 除健康检查外，接口需要鉴权。网页与采集端使用管理令牌，本机 stdio 连接使用独立的受限 AI 工具令牌。AI 工具可以读取非私密记录，获得明确授权后也可以追加文字或导入用户选中的本机文件。它不能管理设置或删除记录。
- [MCP 服务地址](../docs/zh/ai-tools-and-models.md#用服务地址连接本机或其他设备)在创建第一把密钥时启动，使用独立的本机回环端口，只提供 `/mcp`。每把密钥都只能读取，可单独撤销。其他设备可通过私网 HTTPS 共享或 SSH 隧道连接。
- 入库统一进行 Schema 校验、去重和密钥规则拦截。HTTP 200 回执仍须核对 `accepted`、`duplicates`、`rejected`，不能仅凭状态码推进插件游标。
- 删除原始记录时连带清理修正、索引和引用它的旧摘要，写入不含正文的墓碑，并排队重建剩余内容。重建完成前不展示旧摘要。
- 整理进程与 HTTP 服务分开运行；适配器调用已配置的模型服务（包括自部署的兼容接口），或交给已登录的 CLI 调用其模型服务。是否发送文字到云端取决于所选模型。
- 插件 stderr 只用于有界的错误分类，不保存或回显原始内容；第三方插件的读取范围与隔离规则见 [插件说明](../docs/zh/plugins.md)。

```sh
bun test
bun x tsc --noEmit
```

自动测试使用合成数据、临时目录与独立密钥。实际设备权限、钥匙串和长期性能需要单独验收，单元测试不能代替这些结果。
