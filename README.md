<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/readme/mark-dark.png">
    <img src="assets/readme/mark-light.png" width="168" alt="Tacit">
  </picture>
</p>

<p align="center"><b>简体中文</b> · <a href="README.en.md">English</a></p>

<h3 align="center">想起一个词，找回那句话。</h3>

<p align="center">聊天、录音转写和 AI 对话，汇成一条时间线。搜到原话，点开就能读前后文。记录在本机加密保存。</p>

<p align="center">
  <a href="https://tacit.jinso.top/zh/download/"><b>下载</b></a> ·
  <a href="https://tacit.jinso.top/zh/#film">▶ 39 秒了解 Tacit</a> ·
  <a href="https://tacit.jinso.top/zh/">官网</a> ·
  <a href="https://tacit.jinso.top/zh/docs/">快速开始</a>
</p>

<p align="center">
  <a href="https://tacit.jinso.top/zh/#film">
    <picture>
      <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="assets/readme/excerpt-zh-dark.png">
      <source media="(max-width: 600px)" srcset="assets/readme/excerpt-zh-light.png">
      <source media="(prefers-color-scheme: dark)" srcset="assets/readme/hero-zh-dark.png">
      <img src="assets/readme/hero-zh-light.png" width="752" alt="观看 Tacit 短片。Mac 时间线里 15:23 的访谈原话是“开会时，字幕得跟上。会后看稿，人名可别写错。”">
    </picture>
  </a>
</p>

## 为什么做 Tacit

短片里的「回声」是一款虚构的会议应用。团队要给实时字幕选模型。上午的测试结果写在 Claude Code 里，下午的用户访谈录在手机上。

在 Tacit 里搜 **字幕**，两处原话就能一起找到。

> **09:36 · Claude Code · 我的测试记录**<br>
> 同一段录音，小模型出字幕快了两秒。大模型认人名更准。
>
> **15:23 · 手机录音 · 受访者**<br>
> 开会时，字幕得跟上。会后看稿，人名可别写错。

点开任一条记录，都能读到前后的对话。Mac 和 Windows 能记录 Claude Code、Codex 等工具的会话。微信记录默认关闭，开启后只记当前聊天。

## 开始使用

| 设备 | 安装与第一次使用 |
| --- | --- |
| [下载 Mac 版](https://tacit.jinso.top/zh/download/#download-mac) · Apple 芯片，macOS 14+ | 打开 DMG，把 Tacit 拖进「应用程序」。打开后点 **开始记录**，按需授权。首次打开被系统拦住时，见 [Mac 快速上手](docs/zh/trial-guide.md)。 |
| [下载 Windows 版](https://tacit.jinso.top/zh/download/#download-windows) · x64，Windows 10 或 11 | 运行安装包，从开始菜单打开 Tacit。遇到 SmartScreen 提示时，见 [Windows 使用指南](docs/zh/windows.md)。 |
| [下载 Android 版](https://tacit.jinso.top/zh/download/#download-android) · arm64，Android 9+ | 安装 APK，开启录音，下载语音模型并确认自己的声音。手机能[独立录音和转写](docs/zh/android-and-sync.md#手机单独使用)。 |

在 Mac 上打开今天的时间线，点一段活动就能回看原文。还没有记录时，按 **⌘N** 补写一句话，保存后点开试试。想在两端看同一条时间线，再[配对手机](docs/zh/android-and-sync.md#配对手机)。

[国内下载](https://tacit.jinso.top/zh/download/) · [升级与更新日志](docs/zh/changelog.md#如何升级) · [常见问题](docs/zh/faq.md) · [故障排查](docs/zh/troubleshooting.md)

## 让 AI 查记录

在 Mac 或 Windows 的 **设置 › AI** 里连接支持 MCP 的工具。短片里，新对话从这句话开始。

> 实时字幕，咱们用哪个模型？

Agent 查到上面两条记录后，给出了建议。

> 会中用小模型出字幕，跟上发言。会后用大模型，把人名再核一遍。

是否查询由 Agent 决定。你可以在 **设置 › 隐私 › AI 读过什么** 查看记录。你开口时，它可以追加记录、把事项标成完成或改项目名，不能改写或删除原来的记录。[连接指南](docs/zh/ai-tools-and-models.md)

## 记录放在哪里

- 记录和音频加密保存在设备上。在 Mac 或 Windows 上新安装并使用本机后台时，屏幕记录会加密保存当前窗口的截图，默认保留 30 天。将截图发给所选模型生成描述需另行授权。写入前会拦截已识别的密钥，仍可能有遗漏。
- 录音默认在本机转写。选择云端转写时，需要处理的人声片段会发给服务商。云端整理会发送相关文字，AI 工具查到的记录会进入它的对话。模型服务可能收费。
- 配对设备之间端到端加密同步，首次配对后默认启用官方 Tacit Sync，只中转加密消息，可自建或关闭。Tacit 不收集遥测。检查更新不带设备信息，托管方可以看到请求的 IP 地址。

[数据与隐私](docs/zh/privacy-and-data.md) · [自行部署后台](docs/zh/server-deployment.md) · [Windows 使用指南](docs/zh/windows.md)

## 参与开发

| 目录 | 内容 |
| --- | --- |
| [`collector/`](collector/) | Mac 应用（Swift / SwiftUI）：采集、录音、本机转写和桌面小组件 |
| [`android/`](android/README.zh-CN.md) | Android 应用（Kotlin）：录音、转写、加密同步和时间线 |
| [`hub/`](hub/README.zh-CN.md) | 后台服务（Bun）：加密数据库、整理和 MCP |
| [`relay/`](relay/README.zh-CN.md) | 中转信箱，支持 Cloudflare Workers 或 Docker |
| [`site/`](site/README.zh-CN.md) | [官网](https://tacit.jinso.top/zh/)，零依赖静态页 |
| [`windows/`](windows/) | Windows 应用（Tauri） |
| `packages/`、`plugins/`、`schema/` | 共享记录类型、内置数据源和跨端测试样例 |

在 Apple 芯片 Mac 上从源码安装需要 [Bun](https://bun.sh) 和 Xcode 命令行工具。安装脚本会替换本机应用并重启相关服务。

```sh
git clone https://github.com/JinSooo/tacit.git
cd tacit
./install.sh
```

拉取新版本后，运行 `./install.sh` 升级，细节见[从源码安装](docs/zh/installation.md#从源码安装)。运行 `bun run verify` 执行通用检查，仓库规则见 [AGENTS.md](AGENTS.md)。

## 许可证

Tacit 采用 [GNU AGPL-3.0 许可证](LICENSE) 开源：个人和公司都可以免费使用、修改和自己部署；如果把修改后的版本分发出去，或者做成网络服务给别人用，需要按同一许可证公开修改后的源码。需要闭源使用的，可以联系作者单独授权。此前已发布的版本仍按发布时的许可证（FSL-1.1-MIT 或 MIT）。作为 AGPL-3.0 第 7 条的附加许可，允许 Tacit 与高通 QNN 运行库（Qualcomm AI Engine Direct）组合分发，该运行库不必按 AGPL-3.0 提供源码。第三方依赖、字体和下载的模型遵循各自的许可证；内置 Phosphor 图标的许可证见[资源目录](collector/Resources/Phosphor/LICENSE)。
