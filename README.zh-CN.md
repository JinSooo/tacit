<!-- source: README.md @ a327aa031a0a05e3e490f4fbe16bed29539fbf19 -->

[English](README.md) | 简体中文

# Tacit

Tacit 把 AI 对话、聊天和录音放进一条可搜索的时间线，方便你回看每天做了什么、找回当时的原话。

[下载 Mac 版](https://tacit.jinso.top/zh/download/#download-mac) · [下载 Android 版](https://tacit.jinso.top/zh/download/#download-android) · [阅读文档](https://tacit.jinso.top/zh/docs/)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="site/src/assets/product/mac-timeline-zh-dark.png">
  <img src="site/src/assets/product/mac-timeline-zh-light.png" width="1200" height="820" alt="Mac 上的 Tacit 时间线，显示当天概述和具体活动" decoding="async">
</picture>

*真实界面，示例数据。*

## 用一台设备开始

- **只用 Mac。** 在每天的时间线上回看 AI 对话、聊天和录音。[在 Mac 上开始](docs/zh/trial-guide.md)
- **只用 Android。** 手机自己就能录音和转写，不需要电脑。[单独使用 Android](docs/zh/android-and-sync.md#手机单独使用)
- **在两端看同一条时间线。** 配对 Mac 和 Android 后，就能在同一条时间线上查看两台设备的记录。[连接两台设备](docs/zh/android-and-sync.md#配对手机)

## 回看记录和原话

点开一段活动，就能读到它所依据的 AI 对话、聊天或谈话。可以搜一句记得的话、查看当天全部记录，或打开项目看进展。[时间线、搜索与项目](docs/zh/timeline-and-projects.md)

## 让 AI 查询你的记录

记录和回看可以独立使用。想让 AI 帮你查询时，在 Mac 的「设置 › AI」中连接 Claude Code、Codex、Claude Desktop、Antigravity 或其他支持 MCP 的工具。问它上次定了什么、项目做到哪儿，再打开原文核对。[连接 AI 工具](docs/zh/ai-tools-and-models.md)

## 数据放在哪里

记录和音频加密保存在你的设备上。Tacit 在内存里读取屏幕文字，读完就丢弃截图。设备间端到端加密同步，可选的中转信箱只经手加密消息。

用云端模型整理时，相关文字会发给模型服务商。AI 工具查到的记录会进入它的对话。Tacit 不收集遥测数据，官网托管方可以看到检查更新时的 IP 地址。[隐私与数据](docs/zh/privacy-and-data.md)

## 下载、更新与支持

- [下载页](https://tacit.jinso.top/zh/download/)。支持 macOS 14 或更高版本的 Apple 芯片 Mac，以及 Android 9 或更高版本的 arm64 手机。
- [Mac 升级说明](docs/zh/installation.md#mac)和 [Android 更新说明](android/README.zh-CN.md)。当前开发重心在 Mac 和 Android。
- [现有 Windows 版](https://tacit.jinso.top/zh/download/#download-windows)、[Windows 更新说明](docs/zh/windows.md#更新-tacit)和 [Docker 服务端部署](docs/zh/server-deployment.md)。
- [历史版本与发布说明](https://github.com/JinSooo/tacit/releases)、[常见问题](docs/zh/faq.md)和[故障排查](docs/zh/troubleshooting.md)。

## 为 Tacit 贡献

[collector/](collector/) 是 Mac 应用，[android/](android/) 是 Android 应用，[hub/](hub/) 是后台服务，[site/](site/) 是官网。参见[从源码安装](docs/zh/installation.md#从源码安装)和[仓库验证约定](AGENTS.md#验证与发布)。运行 `bun run verify` 执行通用检查。

Tacit 采用 [MIT 许可证](LICENSE)。
