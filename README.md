<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/readme/mark-dark.png">
    <img src="assets/readme/mark-light.png" width="168" alt="Tacit">
  </picture>
</p>

<p align="center"><b>简体中文</b> · <a href="README.en.md">English</a></p>

<h2 align="center">一条时间线，找回原话</h2>

<p align="center">同时搜索录音、AI 对话和聊天。<br>用 MCP 连接 Claude Code 或 Codex，新对话也能查到过去的记录。</p>

<p align="center">
  <a href="https://tacit.jinso.top/zh/download/"><b>下载</b></a> ·
  <a href="https://tacit.jinso.top/zh/#film">▶ 39 秒演示</a> ·
  <a href="https://tacit.jinso.top/zh/">官网</a> ·
  <a href="https://tacit.jinso.top/zh/docs/">快速开始</a>
</p>

<p align="center">
  <picture>
    <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="assets/readme/excerpt-zh-dark.png">
    <source media="(max-width: 600px)" srcset="assets/readme/excerpt-zh-light.png">
    <source media="(prefers-color-scheme: dark)" srcset="assets/readme/hero-zh-dark.png">
    <img src="assets/readme/hero-zh-light.png" width="860" alt="Mac 时间线展开 15:23 的手机访谈，受访者解释为什么会后文稿里的人名不能写错。">
  </picture>
</p>

## 为什么做 Tacit

会议应用「回声」该用哪个模型做实时字幕？上午的测试结果在 Claude Code 里，下午的访谈录在手机上。

在 Tacit 里搜 **字幕**，就能对照两处原话。

> **09:36 至 09:47 · Claude Code**<br>
> 同一段录音，小模型出字幕快了两秒。大模型认人名更准。
>
> **15:23 至 15:24 · 手机录音**<br>
> 开会时，字幕得跟上。会后看稿，人名可别写错。

点开下午的录音，往下读两句，就知道为什么人名这么重要。受访者说，「谁来跟进这件事，就说不清了。」

## 开始使用

Tacit 免费开源，无需注册。记录、搜索和回看原文都不依赖整理模型。

**换电脑要恢复旧记录？** 首次打开时先选 **从备份恢复…**。开始记录或配对后，不能直接把备份恢复到这个库里。

**想备份到自己的网盘？** 可用 Google Drive、百度网盘等客户端同步专用文件夹，或自行上传一份加密文件。配对后，手机和其他电脑需[各自确认加入并单独保存密钥](docs/zh/privacy-and-data.md#只有一台设备开了备份能取回什么)，原声才会随独立的加密文件写入主电脑的网盘文件夹。

| 下载 | 第一次使用 |
| --- | --- |
| [Mac](https://tacit.jinso.top/zh/download/#download-mac) · Apple 芯片，macOS 14+ | 把 Tacit 拖进「应用程序」。首次打开可能提示无法验证开发者，见 [Mac 安装与授权](docs/zh/trial-guide.md)。 |
| [Windows](https://tacit.jinso.top/zh/download/#download-windows) · x64，Windows 10（1809 起）或 Windows 11 | 运行安装包，从开始菜单打开。安装包没有 Windows 代码签名，见 [Windows 安装说明](docs/zh/windows.md)。 |
| [Android](https://tacit.jinso.top/zh/download/#download-android) · arm64，Android 9+ | 安装 APK，开启录音，下载语音模型并确认自己的声音。[手机可以单独使用](docs/zh/android-and-sync.md#手机单独使用)，也可以[连接电脑](docs/zh/android-and-sync.md#配对手机)。 |

**在电脑上试一次。** 全新使用时，先了解下方的[录音和隐私设置](#记录放在哪里)，再点 **开始记录**，按需授权。在时间线按 **⌘N**（Windows 按 **Ctrl+N**），写下「周五试试实时字幕」并保存。打开搜索，输入 **字幕**，点开结果就能读到刚写下的那句话。

[国内下载](https://tacit.jinso.top/zh/download/) · [升级与更新日志](docs/zh/changelog.md#如何升级) · [常见问题](docs/zh/faq.md) · [故障排查](docs/zh/troubleshooting.md)

## 让 AI 查记录

在 Mac 或 Windows 的 **设置 › AI** 里[连接支持 MCP 的工具](docs/zh/ai-tools-and-models.md)。接着上面的例子，你在新对话里问了一句。

> 实时字幕，咱们用哪个模型？

如果 AI 查到了测试和访谈，它就有依据把两个场景分开考虑。

> 会中用小模型出字幕，跟上发言。会后用大模型，把人名再核一遍。

是否查询由 AI 工具决定。你可以在 **设置 › 隐私 › AI 读过什么** 核对它查过的记录。[通过服务地址连接的其他设备](docs/zh/ai-tools-and-models.md#用服务地址连接本机或其他设备)也能只读查询。本机命令连接还可以追加文字记录，或按你的要求[导入本机图片、音频和视频](docs/zh/importing-media.md)。能运行本机 `tacit` 命令的工具还可以把事项标为完成、给项目改名。授权前请核对具体操作。

## 记录放在哪里

- **录音和聊天。** Mac 和 Windows 默认开启录音，首次使用会下载约 280 MB 的语音模型。录音前请先征得对方同意。录音默认在本机转写，选择云端转写会把人声片段发给服务商。微信记录默认关闭，开启后只记录当前打开的聊天。
- **本机存储。** 记录和录音在设备上加密保存。新装桌面版并在本机运行后台时，屏幕记录默认加密保存当前窗口截图 30 天。在线图片描述需单独授权，开启后即使不保存截图也会发送图片。写入前会遮盖识别出的密钥，仍可能遗漏。
- **AI 服务。** 电脑上的自动整理可能使用已登录的 Claude Code 或 Codex，把相关文字发给服务商并消耗额度。它与 MCP 连接各自独立。AI 工具查到的内容会进入它的对话。
- **同步和备份。** 首次配对后默认启用官方 Tacit Sync，只中转端到端加密的消息，可自建或关闭。开启云备份后，加密备份可包含私密记录和录音。请只与可信设备配对，并单独保管恢复密钥。

Tacit 不收集遥测。检查更新不带设备信息，托管方能看到请求的 IP 地址。

[记录范围](docs/zh/sources-and-recording.md) · [数据与隐私](docs/zh/privacy-and-data.md) · [自行部署后台](docs/zh/server-deployment.md)

## 参与开发

| 目录 | 内容 |
| --- | --- |
| [`collector/`](collector/) | Mac 应用，NSH 原生界面与 Swift 系统服务 |
| [`windows/`](windows/) | Windows 应用，NSH 原生界面，Rust 与 Tauri 2 |
| [`android/`](android/README.zh-CN.md) | Android 应用，Kotlin 与 Jetpack Compose |
| [`hub/`](hub/README.zh-CN.md) | Bun 后台服务，负责加密存储、整理和 MCP |
| [`relay/`](relay/README.zh-CN.md) | 中转信箱，支持 Cloudflare Workers 或 Docker |
| [`site/`](site/README.zh-CN.md) | [官网](https://tacit.jinso.top/zh/)和双语文档 |
| `packages/`、`plugins/`、`schema/` | 共享记录类型、内置数据源和跨端测试样例 |

在 Apple 芯片 Mac 上从源码安装需要 [Bun](https://bun.sh)、[Rust](https://rustup.rs/) 和 Xcode 命令行工具。安装脚本会替换本机应用并重启相关服务。

```sh
git clone https://github.com/JinSooo/tacit.git
cd tacit
./install.sh
```

拉取新版本后，运行 `./install.sh` 升级，细节见[从源码安装](docs/zh/installation.md#从源码安装)。运行 `bun run verify` 执行通用检查，仓库规则见 [AGENTS.md](AGENTS.md)。

## 许可证

Tacit 采用 [GNU AGPL-3.0 许可证](LICENSE) 开源：个人和公司都可以免费使用、修改和自己部署；如果把修改后的版本分发出去，或者做成网络服务给别人用，需要按同一许可证公开修改后的源码。需要闭源使用的，可以联系作者单独授权。此前已发布的版本仍按发布时的许可证（FSL-1.1-MIT 或 MIT）。作为 AGPL-3.0 第 7 条的附加许可，允许 Tacit 与高通 QNN 运行库（Qualcomm AI Engine Direct）组合分发，该运行库不必按 AGPL-3.0 提供源码。第三方依赖、字体和下载的模型遵循各自的许可证；内置 Phosphor 图标的许可证见[资源目录](collector/Resources/Phosphor/LICENSE)。
