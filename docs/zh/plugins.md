<!-- source: docs/plugins.md @ e5f75acbdcbc99e0911cbabf8029362980d65721 -->

[English](../plugins.md) | 简体中文

# 扩展数据源

Mac 和 Windows 的设置暂时收起了本地插件安装入口。已安装的插件仍可在 **设置 › 记录 › 数据源插件** 中管理，已有记录和读取进度不变。修改读取路径时，原来的授权仍然可见，确认并保存后才会更换。开发插件时，先看[最小清单](#最小清单)。

## 运行已安装的插件

在 **设置 › 记录 › 数据源插件** 中打开插件详情，核对设置后开启开关。想立即试跑，点 **运行**。开启的插件也会按原来的计划运行。

- 全局暂停记录或停用该来源时，正在运行的插件会停止。
- 插件标明为 AI 会话的问答，Mac 和 Windows 还会按插件提供的起止时间跳过发生在暂停期间或跨过暂停时段的问答，手动重导也一样。旧版没记下的暂停时间无法追溯。若已保存的停用历史损坏，Tacit 会阻止该插件继续读取，仍可卸载。卸载会清除该插件自己的停用历史。见仅针对单个项目的 [Qoder CLI 实验示例](../../examples/qoder-cli-plugin/README.zh-CN.md)。
- **更新插件。** 在插件的详情里检查更新，核对权限和所选文件。新版默认关闭，保留读取进度和兼容的设置。在 Windows 上，如果预览已过期或所选路径无法授权，旧版保留原来的开关状态和读取进度。以前从 Git 安装的插件仍从原仓库更新，并显示固定的提交号。升级 Tacit 会保留已安装的插件。
- **远端后台与同机后台**：电脑连接远端后台时也可以配置、更新、运行和卸载已有插件。
  - 使用**远端后台**时，卸载会移除本机插件、配置和游标，但会保留远端已经保存的记录。
  - 使用**同机后台**时，卸载可以选择保留记录，或永久删除该插件的全部记录。真删会先停用插件、等待退出，再经后台服务分批删除；受影响的总结按剩余记录重新生成。中途中断会保留插件供重试，已删记录不会恢复，墓碑也会防止重装后再次导入已删记录。

## Windows 插件可以使用哪些接口

从[纯文本示例](../../examples/text-file-plugin/plugin.json)或[聊天导出示例](../../examples/chat-export-plugin/README.md)开始。可读取 UTF-8 文本或字节、列目录、查询文件信息，并使用常用路径方法和 SHA-256。插件通过标准输出提交记录和读取进度，Tacit 在写入成功后保存进度。

选择本机盘符上的普通文件或目录。Windows 会拒绝网络路径、目录联接、符号链接和多重硬链接文件。如果 Tacit 读不到 OneDrive 占位文件，把文件导出到本地文件夹，再从那里选择。后续更新也导出到同一位置。

依赖其他 Node.js 模块、Bun API 或原生二进制的插件需要适配。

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
- `permissions` 是用途告知文字，不会授予能力。`access.readFiles` / `access.readDirectories` 引用 `config` 中的文本字段名，桌面设置页会为这些字段提供原生文件/文件夹选择器；目录授权包含子目录。安装、配置和执行都会校验，界面显示拟授权路径；保存时固定其真实路径，不能通过重新指向符号链接扩大权限。系统隐私权限仍需用户另行授权。
- 未提供 `access` 的旧插件只能读取自身代码和自己的游标；需要额外文件时必须修改清单，在更新插件时重新确认权限，不会自动把自由文本声明变成无限权限。不支持网络、写入和子进程权限，不能静默降级。
- `config` 支持 `string`、`number`、`boolean`，可有 `description`、`required`、`default`。表单据此生成。普通配置不支持保存密钥，疑似密钥会被拒绝。不要把密码或令牌放在清单和默认值中。
- 运行时通过 `RA_PLUGIN_CONFIG` 得到配置 JSON。入口仍按 [contracts.md 第 2 节](../contracts.md#2-插件协议) 接收 `--device`、`--state`、`--since`，向 stdout 输出逐行 JSON，stderr 仅作日志，不写入 History。
- Mac 使用 Bun 运行入口，不安装依赖、不加载 `.env`。Windows 可用的 QuickJS 接口见上节。额外的 JavaScript 模块随插件一起打包。两端均禁止联网。
- 当前 Mac 通过 Seatbelt 默认拒绝策略执行第三方插件，只额外允许 Bun 启动所需系统文件、插件代码、其只读游标及获准路径；禁止联网、文件写入（标准输出管道和 `/dev/null` 除外）、启动其他程序和访问钥匙串服务。Tacit 数据和常见凭据目录不能被目录授权覆盖。仍只安装可信来源；内置采集插件沿用既有系统权限，不经过该第三方限制。
- Mac 用系统的 `sandbox-exec` 执行只读隔离。Windows 在 QuickJS WebAssembly 环境运行 JS/TS，只通过原生只读接口访问获准的文件。任一端的隔离不可用时，插件停止并显示原因。
- runner 对来源命名、稳定键、黑名单、记录格式与密钥继续做统一检查。密码管理器和隐私窗口的记录被过滤，其他格式错误、伪造来源或入库失败会阻止游标推进。
- 状态位于数据目录 `plugins/<id>/state.json`，由 runner 成功入库后原子提交，插件只读；代码和配置位于 `extensions/<id>/`。这些是实现路径，用户无需手动编辑。

## 让自己的 AI 写一个聊天来源

把这页文档和几条与导出格式相同的虚构消息交给 AI，可以直接这样说。

> 帮我写一个独立的 Tacit 插件，读取我选择的聊天导出文件。每条消息保留会话名、谁说的、时间和原话。我往文件里追加消息后只收新消息，重新导入同一份文件也只保留一条。给我能直接安装的插件目录和一份虚构样例，我想在 Tacit 里试一下。

每条消息输出一个事件，用插件自己的来源名。把会话 ID 和消息 ID 组合作为稳定的 `source_ref`，从 `--device` 读取设备 ID。`t_start` 用消息实际发生的时间并带时区，`body` 放原话。`context.chat` 填会话名，`context.extra.sender` 填说话人，自己发的消息把 `context.extra.from_me` 填成数字 `1`，对方发的填 `0`。如需填写 `context.app`，用这个聊天应用自己的标识。[记录格式](../../schema/record.schema.json) · [完整示例](../../examples/chat-export-plugin/README.md)

上次读取的位置由 Tacit 保存，插件可从 `--state` 指向的文件读取。首次运行默认回溯最近 7 天。收到 `--since` 就从指定时间开始重读，沿用原来的消息键。结束时输出一行 `checkpoint`，由 Tacit 在入库成功后保存。游标只存进度。

已有聊天样例插件时，用[样例生成器](../../examples/chat-export-plugin/sample.mjs)生成今天的虚构导出文件，选定该文件后连点两次 **运行**。再追加一条消息并运行，应该只多出新消息。在搜索里找一句原话，再到今天的时间线展开那段聊天，可以分别打开自己和对方的原文。

## 写一个 AI 会话来源

本节适用于 Mac 0.18.0 及以上版本，更早的版本不支持通过插件把记录标记为 AI 会话。

把这页文档和一份符合你所用工具格式的虚构导出交给 AI，可以直接这样说。

> 帮我写一个独立的 Tacit 插件，读取我选择的 AI 会话导出文件。保留会话主题、工作目录、时间、用户输入和 AI 的最终回复。我往文件里追加后只收新的批次，重读时用同一个键去重。给我能直接安装的插件目录和一份虚构导出，我想在 Tacit 里试一下。

- 使用插件自己的 `plugin.ext_…` 来源，将 `context.extra.ai_session` 设为数字 `1`。Tacit 会按 AI 会话处理这些记录，让它们进入时间线、当天概述、项目归属和 AI 查询。来源显示名取插件清单里的 `name`。
- 每批输出一条 `span`。`t_start` 和 `t_end` 用该批消息的实际起止时刻并带时区，`title` 填会话主题，有工作目录时在 `context.cwd` 填绝对路径。
- `body` 只按顺序保留用户输入和 AI 最终回复。每条以 `[我] ` 或 `[AI] ` 开头，消息之间空一行。跳过工具调用、内部推理和系统消息。
- 为每条记录提供稳定的 `source_ref`。同一会话的各批在 `#` 前用同一个会话 ID，后面加各批自己的标识，比如 `moon-garden#b1`。重读时沿用原键。`--state` 和 `--since` 的用法与聊天来源相同。

如果已安装样例插件，生成一份虚构导出并运行插件一次。到今天的时间线打开草稿，或搜索其中一句原话。[完整的 AI 会话插件样例](../../examples/ai-session-plugin/README.md)

## 本机 CLI（可选，用于调试）

开发时可以通过本机 CLI 预览或调试（界面使用相同入口）：

```sh
printf '%s\n' '{"action":"prepare","source":"/absolute/path/to/plugin"}' | bun hub/src/cli.ts plugins
# 输出 preview.ticket、manifest、values。确认权限后再 install，或 discard 清理预览。
# 以下命令会执行已安装的插件，通常应从 Mac 和 Windows 的设置页启动，由它处理启停和串行调度。
bun hub/src/cli.ts plugin-run ext-text-file --hub http://127.0.0.1:47823
# 让已安装的聊天插件在同一沙箱里，从指定时刻重新导入。
bun hub/src/cli.ts plugin-run ext-chat-export --hub http://127.0.0.1:47823 --since 2026-01-01T00:00:00Z
```

`plugins` 从 stdin 读取 JSON：`list`；`prepare {source,id?}`（id 表示更新）；`install {ticket,values}`；`configure {id,values}`；`discard {ticket}`；`uninstall {id,deleteRecords,hub?}`。管理命令不读取系统采集来源，不打开数据库。界面负责操作确认与串行化，请不要在界面操作期间另开 CLI 修改同一个插件。
