<!-- source: docs/plugins.md @ dce5bb445bff051c857101185b9fa747b1227778 -->

[English](../plugins.md) | 简体中文

# 扩展数据源

在 Mac 上，你可以从本地目录安装读取文件或目录的自定义数据源插件。Windows 暂不提供自定义文件插件。

## 在 Mac 上安装、运行、更新和卸载

1. 打开 **设置 › 数据源 › 添加数据源 › 从本地目录安装插件…**（安装弹窗里也提供 **插件开发文档** 链接，可直接打开本页）。
2. 选择包含 `plugin.json` 的本地目录。Tacit 只读取清单并复制代码快照，不会运行插件。
3. 预览插件声明的权限和配置。凡是在 `access` 中声明的文件或目录字段，界面会提供系统原生文件/文件夹选择器供你挑选输入路径。
4. 确认权限并安装。安装后默认**停用**。
5. 进入该数据源的详情页，确认配置后开启开关，再点 **立即运行** 马上试跑一次（之后也会按正常节奏定时运行）。

生命周期说明：

- 全局暂停记录或停用该来源时，正在运行的插件会停止。
- **更新**：在数据源详情里点 **更新**，Tacit 会从原来源重新读取，并再次展示完整权限和配置。存量从 Git 安装的插件仍可从原 Git 来源更新（并展示固定提交号）；新安装界面只接收本地目录。确认更新后会先停用并替换代码，保留游标和兼容配置，确认无误后再手动开启。升级主程序会保留已安装的插件。
- **远端后台与同机后台**：Mac 连接远端后台时也可以正常安装、配置、更新、运行和卸载本地插件。
  - 使用**远端后台**时，卸载会移除本机插件、配置和游标，但会保留远端已经保存的记录。
  - 使用**同机后台**时，卸载可以选择保留记录，或永久删除该插件的全部记录。真删会先停用插件、等待退出，再经后台服务分批删除；受影响的总结按剩余记录重新生成。中途中断会保留插件供重试，已删记录不会恢复，墓碑也会防止重装后再次导入已删记录。

## 最小清单

插件目录包含 `plugin.json` 和入口文件。完整可运行示例见 [文本文件插件](../../examples/text-file-plugin) 和自足的 [聊天导出插件示例](../../examples/chat-export-plugin/)。示例都不会默认安装，安装后也不默认开启。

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

## 交给你的 AI 写插件

不需要克隆 Tacit 主项目。把下面这段简短提示连同你的导出文件格式（用虚构样例）交给你的 AI，就能在任意本地目录生成一个自足插件（`plugin.json` + `main.ts`）：

```text
帮我在本地目录写一个自足的 Tacit 数据源插件（plugin.json + main.ts），不依赖 Tacit 主项目，只用 Bun / Node 内置模块。

要求：
1. plugin.json：schema 为 1，id 以 "ext-" 开头（记录的 source 对应为 "plugin.ext_..."），entry 为 "main.ts"，用 access.readFiles 或 access.readDirectories 引用 config 里的字符串路径字段，不要在配置或默认值里放密钥。
2. 从环境变量 RA_PLUGIN_CONFIG 读配置 JSON，解析命令行参数 --device、--state、--since。--state 文件只读不写，退出前向 stdout 输出最后一行 {"type":"checkpoint","state":{...}}。不联网、不写文件、不启动子进程。
3. 每条数据向 stdout 输出一行 {"type":"record","record":{...}}。必填字段：id（26 位 ULID）、schema: 1、device、source、source_ref（每条消息的稳定键，保证重复导入不重复）、kind: "event"、t_start（带时区的 RFC 3339 时间戳）、title（不超过 200 字）、body（该条原话）、capture: {"method":"file"}、sensitivity: "normal"。
4. 如果是聊天记录，设置 context.chat 为会话名，context.extra.from_me 为 1（自己发）或 0（对方发），context.extra.sender 为发送者称呼（可选 context.extra.group: 0 或 1）。
5. 同时给我一份虚构数据的样例输入文件和试跑命令。
```

### 虚构聊天记录示例

stdout 里每条聊天记录与末尾游标的格式如下（虚构数据）：

```json
{"type":"record","record":{"id":"01JEXAMP1E0000000000000001","schema":1,"device":"mac","source":"plugin.ext_demo_chat","source_ref":"conv-northstar:msg-1042","kind":"event","t_start":"2026-11-18T14:22:00+08:00","title":"北极星发布组 · 我","body":"周五前把导出字段定下来。","context":{"chat":"北极星发布组","extra":{"sender":"我","from_me":1,"group":1}},"capture":{"method":"file"},"sensitivity":"normal"}}
{"type":"checkpoint","state":{"lastTimestamp":"2026-11-18T14:22:00+08:00"}}
```

让聊天导入在 Tacit 里正常工作的几个关键点：

- **稳定 `source_ref`**：每条消息用稳定的自然键（例如会话 ID + 消息 ID，或会话、发送者、时间戳和正文哈希），反复导入同一文件时不会产生重复记录。
- **会话名与谁说的（`from_me`）**：填好 `context.chat`（会话名）、`context.extra.from_me`（整数 `1` 表示自己、`0` 表示对方）和 `context.extra.sender`（称呼），Tacit 就能按会话归段、按本人发言权衡权重，并在整理和展示时区分说话人。
- **时间戳与每条原话**：`t_start` 用带时区的 RFC 3339 字符串，`body` 放每条消息的原话正文。
- **游标（`--state` 与 `checkpoint`）**：存在 `--state` 时只读它以跳过已导入内容（收到 `--since` 时按回溯时间重读），最后输出一行 `checkpoint`；插件自身绝不写文件。
- **只读与隐私边界**：只读取 `RA_PLUGIN_CONFIG` 里用户选定的文件或目录，不联网、不写文件、不启子进程；跳过空占位或疑似密钥，不把密钥写进配置。

### 试跑与验证

1. **先用命令行试跑**：用 Bun 直接对虚构样例文件运行入口，检查 stdout 输出的每一行 JSON：

   ```sh
   RA_PLUGIN_CONFIG='{"path":"/abs/path/to/sample-export.json"}' \
     bun --no-install --no-env-file /abs/path/to/your-plugin/main.ts --device mac
   ```

   确认每行都是合法 JSON、`source` 与 `plugin.<把 id 里的 - 换成 _>` 一致、连跑两次 `source_ref` 完全相同、`from_me` 为 `0` 或 `1`，且最后一行是 `checkpoint`。
2. **安装并连跑两次验证去重**：在 Mac 打开 **设置 › 数据源 › 添加数据源 › 从本地目录安装插件…**，选定输入文件并安装，开启开关后点 **立即运行**；再点一次 **立即运行**，确认不会导入重复记录。
3. **验证搜索与时间线回点**：在搜索里查样例消息里的特征词，再切到对应日期的时间线展开活动，确认可以点回导入的原话记录。

## 本机 CLI（可选，用于调试）

开发时可以通过本机 CLI 预览或调试（界面使用相同入口）：

```sh
printf '%s\n' '{"action":"prepare","source":"/absolute/path/to/plugin"}' | bun hub/src/cli.ts plugins
# 输出 preview.ticket、manifest、values。确认权限后再 install，或 discard 清理预览。
# 以下命令会执行已安装的插件，通常应从 Mac 设置页启动，由它处理启停和串行调度。
bun hub/src/cli.ts plugin-run ext-text-file --hub http://127.0.0.1:47823
```

`plugins` 从 stdin 读取 JSON：`list`；`prepare {source,id?}`（id 表示更新）；`install {ticket,values}`；`configure {id,values}`；`discard {ticket}`；`uninstall {id,deleteRecords,hub?}`。管理命令不读取系统采集来源，不打开数据库。界面负责操作确认与串行化，请不要在界面操作期间另开 CLI 修改同一个插件。
