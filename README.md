<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/readme/mark-dark.png">
    <img src="assets/readme/mark-light.png" width="168" alt="Tacit">
  </picture>
</p>

<p align="center"><b>简体中文</b> · <a href="README.en.md">English</a></p>

<h3 align="center">在时间线上，找回当时的原话。</h3>

<p align="center">AI 对话、聊天和录音，按天排列，在本机加密。</p>

<p align="center">
  <a href="https://tacit.jinso.top/zh/download/"><b>下载</b></a> ·
  <a href="https://tacit.jinso.top/zh/">官网</a> ·
  <a href="https://tacit.jinso.top/zh/docs/">快速开始</a>
</p>

<p align="center">
  <picture>
    <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="assets/readme/excerpt-zh-dark.png">
    <source media="(max-width: 600px)" srcset="assets/readme/excerpt-zh-light.png">
    <source media="(prefers-color-scheme: dark)" srcset="assets/readme/hero-zh-dark.png">
    <img src="assets/readme/hero-zh-light.png" width="752" alt="Mac 时间线中展开了 13:10 的录音，原话是“离线下载先按省做，一个省一个包。”">
  </picture>
</p>

## 为什么做 Tacit

上周开会定了一个方案，后来又在几个 AI 窗口里讨论。今天接着做时，只记得一句话，却想不起是在哪儿说的。

- **按天回看。** Mac 能记录 Claude Code、Codex 等 10 款工具的会话。微信默认关闭，开启后只记当前聊天。
- **从结论读回原话。** 搜记得的几个字，点开活动，核对对应的对话或录音转写。
- **接着做。** 在新对话里，请接入 Tacit 的 AI 工具查找上次的决定和依据。

## 开始使用

| 设备 | 安装与第一次使用 |
| --- | --- |
| [下载 Mac 版](https://tacit.jinso.top/zh/download/#download-mac) · Apple 芯片，macOS 14+ | 打开 DMG，把 Tacit 拖进「应用程序」。打开后点 **开始记录**，按需授权。首次打开被系统拦住时，见 [Mac 快速上手](docs/zh/trial-guide.md)。 |
| [下载 Android 版](https://tacit.jinso.top/zh/download/#download-android) · arm64，Android 9+ | 安装 APK，开启录音，下载语音模型并确认自己的声音。手机能[独立录音和转写](docs/zh/android-and-sync.md#手机单独使用)。 |

在 Mac 上打开今天的时间线，点一段活动就能回看原文。还没有记录时，按 **⌘N** 补写一句话，保存后点开试试。想在两端看同一条时间线，再[配对手机](docs/zh/android-and-sync.md#配对手机)。

[国内下载](https://tacit.jinso.top/zh/download/) · [升级与更新日志](docs/zh/changelog.md#如何升级) · [常见问题](docs/zh/faq.md) · [故障排查](docs/zh/troubleshooting.md)

## 让 AI 查记录

在 Mac 的 **设置 › AI** 里连接支持 MCP 的工具。以图里的录音为例，可以这样问：

> 请在 Tacit 里搜“按省”。离线地图第一版按省还是按城市下载？给我看当时的原话。

核对 13:10 的录音就能看到，“离线下载先按省做，一个省一个包。”是否查询由 AI 工具决定。你可以在 **设置 › 隐私 › AI 读过什么** 查看记录。工具可以按你的明确要求追加记录，不能修改或删除已有内容。[连接指南](docs/zh/ai-tools-and-models.md)

## 记录放在哪里

- 记录和音频加密保存在设备上。屏幕截图只在内存里用于识字。写入前会拦截已识别的密钥，仍可能有遗漏。
- 录音默认在本机转写。选择云端转写时，需要处理的人声片段会发给服务商。云端整理会发送相关文字，AI 工具查到的记录会进入它的对话。模型服务可能收费。
- 配对设备之间端到端加密同步，可选的中转信箱只处理加密消息。Tacit 不收集遥测。检查更新不带设备信息，托管方可以看到请求的 IP 地址。

[数据与隐私](docs/zh/privacy-and-data.md) · [自行部署后台](docs/zh/server-deployment.md) · [现有 Windows 版本](docs/zh/windows.md)

## 参与开发

| 目录 | 内容 |
| --- | --- |
| [`collector/`](collector/) | Mac 应用（Swift / SwiftUI）：采集、录音、本机转写和桌面小组件 |
| [`android/`](android/README.zh-CN.md) | Android 应用（Kotlin）：录音、转写、加密同步和时间线 |
| [`hub/`](hub/README.zh-CN.md) | 后台服务（Bun）：加密数据库、整理和 MCP |
| [`relay/`](relay/README.zh-CN.md) | 中转信箱，支持 Cloudflare Workers 或 Docker |
| [`site/`](site/README.zh-CN.md) | [官网](https://tacit.jinso.top/zh/)，零依赖静态页 |
| [`windows/`](windows/) | 现有的 Windows 应用（Tauri） |
| `packages/`、`plugins/`、`schema/` | 共享记录类型、内置数据源和跨端测试样例 |

在 Apple 芯片 Mac 上从源码安装需要 [Bun](https://bun.sh) 和 Xcode 命令行工具。安装脚本会替换本机应用并重启相关服务。

```sh
git clone https://github.com/JinSooo/tacit.git
cd tacit
./install.sh
```

拉取新版本后，运行 `./install.sh` 升级，细节见[从源码安装](docs/zh/installation.md#从源码安装)。运行 `bun run verify` 执行通用检查，仓库规则见 [AGENTS.md](AGENTS.md)。

## 许可证

Tacit 采用 [MIT 许可证](LICENSE)。第三方依赖、字体和下载的模型遵循各自的许可证；内置 Phosphor 图标的许可证见[资源目录](collector/Resources/Phosphor/LICENSE)。
