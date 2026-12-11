<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/readme/mark-dark.png">
    <img src="assets/readme/mark-light.png" width="160" alt="Tacit">
  </picture>
</p>

<h3 align="center">AI 对话、聊天和录音，自动放进一条时间线。</h3>

<p align="center">点开任何一段都能读到原话，通过 MCP 让任意 AI 工具查到你上次做到哪儿。</p>

<p align="center">
  <a href="https://tacit.jinso.top/zh/download/"><b>下载</b></a> ·
  <a href="https://tacit.jinso.top/zh/">官网</a> ·
  <a href="https://tacit.jinso.top/zh/docs/">文档</a> ·
  <a href="docs/zh/changelog.md">更新日志</a>
</p>

<p align="center"><sub>macOS 14+（Apple 芯片）· Android 9+（arm64）· MIT 许可证 · <a href="README.en.md">English</a></sub></p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/readme/hero-zh-dark.png">
    <img src="assets/readme/hero-zh-light.png" width="100%" alt="12 月 2 日的时间线展开了一段录音的原话，旁边是 AI 工具通过 MCP 查同一天的记录">
  </picture>
</p>

## 让 AI 工具查你的记录

记录和回看不连 AI 也能用。Tacit 提供标准本地 MCP 服务：在 Mac 的 **设置 › AI** 里一键接入常用工具，或复制配置连上任意支持 MCP 的客户端，然后直接问：

> 昨天下午我主要在做什么？
>
> 这个项目上次定了哪些事，还有什么没做完？
>
> 把这次讨论的结论记到历史里。

AI 工具只读你的记录，只有你明确要求时才追加一条，不能改动或删除已有记录；每次查询都能在 **设置 › 隐私 › AI 读过什么** 里看到。[连接 AI 工具](docs/zh/ai-tools-and-models.md)

## 会记下哪些内容

打开 Tacit 就开始记，不用手动操作。每天由你选的模型整理一遍：写出当天概述，把同一件事的记录归在一起，每段都留着原话。

- **AI 对话**：Claude Code、Codex 等 10 款本机 AI 工具里，你说的话和 AI 的最终回复。
- **微信**：Mac 上正打开的聊天，默认关闭，需要时打开。
- **录音**：Mac 或手机录下的谈话，在设备上转成文字。
- **屏幕和网页**：文字可以搜到，整理每天时只用来标出时间。

[来源与录音](docs/zh/sources-and-recording.md)

## 回看记录和原话

点开一段活动，就能读到它依据的 AI 对话、聊天或谈话。也可以搜一句记得的话、查看当天的全部记录，或打开项目看进展和还没定的事。总结难免漏掉细节，所以原话始终点一下就能看到。[时间线、搜索与项目](docs/zh/timeline-and-projects.md)

## 从一台设备开始

- **只用 Mac。** 在每天的时间线上回看 AI 对话、聊天和录音。[在 Mac 上开始](docs/zh/trial-guide.md)
- **只用 Android。** 手机自己就能录音和转写，不需要电脑。[单独使用 Android](docs/zh/android-and-sync.md#手机单独使用)
- **在两端看同一条时间线。** 配对 Mac 和 Android 后，两台设备的记录排在同一条时间线上。[连接两台设备](docs/zh/android-and-sync.md#配对手机)

## 数据放在哪里

记录和音频都加密存在你的设备上。屏幕文字在内存里读，读完就丢掉截图。

- **录音**：默认在设备上转写，原始音频加密保存，保留几天由你定。
- **私钥**：读到的私钥在写入前就换成占位符，从不落盘。
- **同步**：在你的设备之间端到端加密，可选的中转信箱只经手加密消息。
- **模型与 AI 工具**：选用云端模型整理时，相关文字会发给模型服务商；AI 工具查到的记录会进入它的对话。

Tacit 不收集遥测数据。检查更新不带设备信息，但官网托管方能看到请求的 IP 地址。[隐私与数据](docs/zh/privacy-and-data.md)

## 下载与安装

在 Mac 上（Apple 芯片，macOS 14 或更高版本）：

1. 从[下载页](https://tacit.jinso.top/zh/download/)下载 DMG，把 Tacit 拖进「应用程序」。
2. 打开 Tacit。Tacit 用自己的证书签名，macOS 可能拦住首次打开，到 **系统设置 › 隐私与安全性** 点 **仍要打开**。
3. 点 **开始记录**，按准备清单给辅助功能和麦克风授权。

详细步骤见[快速上手](docs/zh/trial-guide.md)。Android 手机（arm64，Android 9 或更高版本）在同一个下载页装 APK，不需要电脑也能录音和转写，见 [Android 与多设备同步](docs/zh/android-and-sync.md)。

- 升级：[Mac 升级说明](docs/zh/installation.md#mac)、[Android 更新说明](android/README.zh-CN.md)。
- 当前开发重心在 Mac 和 Android。[现有 Windows 版](https://tacit.jinso.top/zh/download/#download-windows)和 [Docker 自建服务端](docs/zh/server-deployment.md)仍可使用。
- 遇到问题：[常见问题](docs/zh/faq.md)、[出错了怎么办](docs/zh/troubleshooting.md)。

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

从源码装到本机（需要 [Bun](https://bun.sh) 和 Xcode 命令行工具）：

```sh
git clone https://github.com/JinSooo/tacit.git
cd tacit
./install.sh
```

再运行一次 `./install.sh` 就是升级，细节见[从源码安装](docs/zh/installation.md#从源码安装)。运行 `bun run verify` 执行通用检查，仓库规则见 [AGENTS.md](AGENTS.md)。

## 许可证

Tacit 采用 [MIT 许可证](LICENSE)。第三方依赖、字体和下载的模型遵循各自的许可证；内置 Phosphor 图标的许可证见[资源目录](collector/Resources/Phosphor/LICENSE)。
