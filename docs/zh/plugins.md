<!-- source: docs/plugins.md @ 633b3f91ae1795d1fb6ca72fcdf77ebae564994d -->

[English](../plugins.md) | 简体中文

# 扩展数据源

在 Mac 上，你可以从本地目录安装读取文件或目录的自定义数据源插件。Windows 暂不提供自定义文件插件。

## 在 Mac 上安装、运行、更新和卸载

1. 打开 **设置 › 数据源 › 添加数据源 › 从本地目录安装插件…**（安装弹窗里也提供 **插件开发文档** 链接，可直接打开本页）。
2. 选择包含 `plugin.json` 的本地目录。Tacit 只读取清单并复制代码快照，不会运行插件。
3. 预览插件声明的权限和配置。凡是在 `access` 中声明的文件或目录字段，界面会提供系统原生文件/文件夹选择器供你挑选输入路径。
4. 确认权限并安装。安装后默认**停用**。
5. 进入该数据源的详情页，确认配置后开启开关，再点 **运行** 试跑一次（之后也会按正常节奏定时运行）。

- 全局暂停记录或停用该来源时，正在运行的插件会停止。
- **更新**：在数据源详情里点 **检查并更新…**，Tacit 会从原来源重新读取，并再次展示完整权限和配置。存量从 Git 安装的插件仍可从原 Git 来源更新（并展示固定提交号）；新安装界面只接收本地目录。确认更新后会先停用并替换代码，保留游标和兼容配置，确认无误后再手动开启。升级主程序会保留已安装的插件。
- **远端后台与同机后台**：Mac 连接远端后台时也可以正常安装、配置、更新、运行和卸载本地插件。
  - 使用**远端后台**时，卸载会移除本机插件、配置和游标，但会保留远端已经保存的记录。
  - 使用**同机后台**时，卸载可以选择保留记录，或永久删除该插件的全部记录。真删会先停用插件、等待退出，再经后台服务分批删除；受影响的总结按剩余记录重新生成。中途中断会保留插件供重试，已删记录不会恢复，墓碑也会防止重装后再次导入已删记录。

## 最小清单

插件目录包含 `plugin.json` 和入口文件。完整可运行示例见 [文本文件插件](../../examples/text-file-plugin/plugin.json) 和自足的 [聊天导出插件示例](../../examples/chat-export-plugin/README.md)。示例都不会默认安装，安装后也不默认开启。

```json
{
  "schema": 1,
  "id": "ext-text-file",
  "name": "文本文件",
  "version": "1.0.0",
  "description": "读取用户指定的 UTF-8 文本文件。",
  "entry": "main.ts",
  "permissions": ["读取配置指定的单个文本文件"],
  "access": {"readFiles": ["path"]},
  "config": [
    {"key": "path", "label": "文件完整路径", "type": "string", "required": true}
  ]
}
```

- `id` 用 `ext-` 开头的小写字母、数字和连字符，与内置来源隔离。记录的 `source` 是 `plugin.` 加 id，并把 `-` 改成 `_`，例如 `plugin.ext_text_file`；必须提供稳定的 `source_ref`。其他来源的输出会被拒绝。
- `entry` 是目录内的 `.ts` / `.js` / `.mjs` 文件，不能使用绝对路径、`..` 或符号链接。目录最多 25 MB、2000 个文件，`.git` 不复制。
- `permissions` 是用途告知文字，不会授予能力。`access.readFiles` / `access.readDirectories` 引用 `config` 中的文本字段名，Mac 设置页会为这些字段提供原生文件/文件夹选择器；目录授权包含子目录。安装、配置和执行都会校验，界面显示拟授权路径；保存时固定其真实路径，不能通过重新指向符号链接扩大权限。系统隐私权限仍需用户另行授权。
- 未提供 `access` 的旧插件只能读取自身代码和自己的游标；需要额外文件时必须更新清单并重新确认安装，不会自动把自由文本声明变成无限权限。不支持网络、写入和子进程权限，不能静默降级。
- `config` 支持 `string`、`number`、`boolean`，可有 `description`、`required`、`default`。表单据此生成。普通配置不支持保存密钥，疑似密钥会被拒绝。不要把密码或令牌放在清单和默认值中。
- 运行时通过 `RA_PLUGIN_CONFIG` 得到配置 JSON。入口仍按 [contracts.md 第 2 节](../contracts.md#2-插件协议) 接收 `--device`、`--state`、`--since`，向 stdout 输出逐行 JSON，stderr 仅作日志，不写入 History。
- Bun 执行入口，不自动安装依赖或加载 `.env`。第三方插件完全自足，不依赖 Tacit 主仓库——只使用 Bun / Node 内置模块，其余代码随插件打包。插件不能联网，也不能调用模型。
- 当前 Mac 通过 Seatbelt 默认拒绝策略执行第三方插件，只额外允许 Bun 启动所需系统文件、插件代码、其只读游标及获准路径；禁止联网、文件写入（标准输出管道和 `/dev/null` 除外）、启动其他程序和访问钥匙串服务。Tacit 数据和常见凭据目录不能被目录授权覆盖。仍只安装可信来源；内置采集插件沿用既有系统权限，不经过该第三方限制。
- 实现使用本机 `/usr/bin/sandbox-exec`。Apple 已将此命令标为 deprecated，长期应转向 App Sandbox/XPC；不是对未来 macOS 的兼容承诺。工具缺失、隔离启动失败或其他平台都会拒绝执行第三方插件并显示原因，不会无隔离运行。
- runner 对来源命名、稳定键、黑名单、记录格式与密钥继续做统一检查。密码管理器和隐私窗口的记录被过滤，其他格式错误、伪造来源或入库失败会阻止游标推进。
- 状态位于数据目录 `plugins/<id>/state.json`，由 runner 成功入库后原子提交，插件只读；代码和配置位于 `extensions/<id>/`。这些是实现路径，用户无需手动编辑。

## 让自己的 AI 写一个聊天来源

把这页文档和几条与导出格式相同的虚构消息交给 AI，可以直接这样说。

> 帮我写一个独立的 Tacit 插件，读取我选择的聊天导出文件。每条消息保留会话名、谁说的、时间和原话。我往文件里追加消息后只收新消息，重新导入同一份文件也只保留一条。给我能直接安装的插件目录和一份虚构样例，我想在 Tacit 里试一下。

每条消息输出一个事件，用插件自己的来源名。把会话 ID 和消息 ID 组合作为稳定的 `source_ref`，从 `--device` 读取设备 ID。`t_start` 用消息实际发生的时间并带时区，`body` 放原话。`context.chat` 填会话名，`context.extra.sender` 填说话人，自己发的消息把 `context.extra.from_me` 填成数字 `1`，对方发的填 `0`。如需填写 `context.app`，用这个聊天应用自己的标识。[记录格式](../../schema/record.schema.json) · [完整示例](../../examples/chat-export-plugin/README.md)

上次读取的位置由 Tacit 保存，插件可从 `--state` 指向的文件读取。首次运行默认回溯最近 7 天。收到 `--since` 就从指定时间开始重读，沿用原来的消息键。结束时输出一行 `checkpoint`，由 Tacit 在入库成功后保存。游标只存进度。

用[样例生成器](../../examples/chat-export-plugin/sample.mjs)生成今天的虚构导出文件，在 Tacit 安装插件，选定该文件后连点两次 **运行**。再追加一条消息并运行，应该只多出新消息。在搜索里找一句原话，再到今天的时间线展开那段聊天，可以分别打开自己和对方的原文。

## 本机 CLI（可选，用于调试）

开发时可以通过本机 CLI 预览或调试（界面使用相同入口）：

```sh
printf '%s\n' '{"action":"prepare","source":"/absolute/path/to/plugin"}' | bun hub/src/cli.ts plugins
# 输出 preview.ticket、manifest、values。确认权限后再 install，或 discard 清理预览。
# 以下命令会执行已安装的插件，通常应从 Mac 设置页启动，由它处理启停和串行调度。
bun hub/src/cli.ts plugin-run ext-text-file --hub http://127.0.0.1:47823
# 让已安装的聊天插件在同一沙箱里，从指定时刻重新导入。
bun hub/src/cli.ts plugin-run ext-chat-export --hub http://127.0.0.1:47823 --since 2026-01-01T00:00:00Z
```

`plugins` 从 stdin 读取 JSON：`list`；`prepare {source,id?}`（id 表示更新）；`install {ticket,values}`；`configure {id,values}`；`discard {ticket}`；`uninstall {id,deleteRecords,hub?}`。管理命令不读取系统采集来源，不打开数据库。界面负责操作确认与串行化，请不要在界面操作期间另开 CLI 修改同一个插件。
