<!-- source: README.md @ 78ef6a8f1fcacea8356999f2da0e80c339340117 -->

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/readme/hero-dark.png">
    <img src="assets/readme/hero-light.png" alt="Tacit：把每天做的事理成时间线，也让 AI 接着做" width="100%">
  </picture>
</p>

<p align="center">
  <b>跨设备把每天的活动与对话整理成一条时间线，给你回看，也通过 MCP 让支持 MCP 的 AI 工具按需查询。</b>
</p>

<p align="center">
  <a href="https://github.com/JinSooo/tacit/releases"><img src="https://img.shields.io/badge/%E4%B8%8B%E8%BD%BD-Tacit-3b7468?style=flat-square" alt="下载"></a>
  <img src="https://img.shields.io/badge/macOS-14%2B_(arm64)-211f1d?style=flat-square&logo=apple" alt="macOS 14+ arm64">
  <img src="https://img.shields.io/badge/Windows-10%2F11_(x64)-211f1d?style=flat-square" alt="Windows 10/11 x64">
  <img src="https://img.shields.io/badge/Android-9%2B_(arm64)-211f1d?style=flat-square&logo=android" alt="Android 9+ arm64">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-211f1d?style=flat-square" alt="MIT"></a>
</p>

<p align="center">
  <a href="https://tacit.jinso.top/zh/">官网</a> ·
  <a href="#开始使用">开始使用</a> ·
  <a href="#它能做什么">功能</a> ·
  <a href="#连接-ai">连接 AI</a> ·
  <a href="#数据与隐私">数据与隐私</a> ·
  <a href="#常见问题">常见问题</a> ·
  <a href="#开发">开发</a>
</p>

<p align="center">
  <a href="README.md">English</a> · <b>简体中文</b>
</p>

---

每开一个新的 AI 会话，都要把背景重新讲一遍：这个项目做到哪了、上次定了什么、还卡在哪。Tacit 在后台记下你和 AI 的对话、微信聊天和录音，记录库加密保存在自己的设备上。Tacit 用你配置的模型服务或已登录的 Claude Code、Codex 账号整理出每天发生的事和你的决定，连上的 AI 工具可以主动查询。离开电脑时，Android 端同样可以在本地录音转写，加密同步到 Mac 或 Windows 电脑，并在手机上回看时间线，每条结论都能点回原文。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/readme/widget-dark.png">
    <img src="assets/readme/widget-light.png" alt="Tacit 桌面小组件：大号和中号，显示当天概述、活动条和最近几段活动" width="760">
  </picture>
  <br>
  <sub>桌面小组件（示例数据）：当天概述、今天的活动条和最近几段，点一下打开当天时间线。</sub>
</p>

## 它能做什么

**📅 一天一条时间线**
记录入库后实时生成草稿段，每段连续的活动一行：几点开始、做了什么、用了哪些应用；活动安静满 30 分钟后，可在下一轮整理时由模型润色。顶部是 2 到 4 句的当天概述，默认每小时更新。打开今天的时间线时，如果还有新草稿且距离上次整理已超过 30 分钟，也会排一次整理。点开一段，原地展开它的原始记录。在 Mac 工具栏的 **…** 菜单或时间线底部点 **这一天的全部记录**，就能按来源回看全天记录。

**📁 项目现在怎么样了**
项目页上面是一句话概况，接着是正在推进的几件事，每件写明进展和还没定的事，点开就能读这件事跨天的经过。再往下按天列出这个项目最近的进展。AI 记错了的地方，可以在这里改正。

**🤖 让 AI 接着做**
AI 在仓库里开始干活时，可以先查当前项目的进展：正在推进的事和还没定的问题。它也能查：昨天下午在做什么、上次定了什么、这条结论出自哪段对话。

**🔍 找回看过的东西**
屏幕和浏览器上的文字都能搜到，可以按日期、来源或设备筛选，搜到的结果直接展开原文。

**🎙️ 会议与聊天**
录音在 Mac、Windows 和 Android 本机转写，按场整理出总结和去掉口头禅的原文，只分“我”和“对方”。微信对话在 Mac 和 Windows 上按需添加：Mac 在 **设置 › 记录 › 添加数据源 › 微信对话**、Windows 在 **设置 › 数据源 › 添加数据源 › 微信对话** 选中后立即开启，按聊天拆成逐条消息。

**📱 Android 随身记录与查看**
离开电脑时的当面交谈与会议由 Android 端在本地加密录音转写，转写可同步到 Mac、Windows 电脑或独立部署的后台。局域网和 Tailscale 都能直连，也可以通过加密的中转信箱投递。配对后能在手机上看全天时间线，单独使用时也能为每场对话生成总结。

**🪟 桌面小组件**
Mac 提供中号和大号两种小组件，抬眼就能看到今天做了哪些事。

**🌐 中文与英文**
界面与整理结果支持简体中文和英文，全新安装默认跟随系统语言，已有安装升级保持中文；Mac 和 Windows 可在 **设置 › 通用** 中切换，Android 使用系统应用语言设置。

## 工作方式

<p align="center">
  <img src="assets/readme/how-it-works.svg" alt="记录由你配置的服务整理，进入时间线和 AI 查询接口" width="100%">
</p>

不同来源的权重不一样，按离你本人的意图远近排：你说的、写的最重要，别人对你说的其次，你看过的最低。所以 AI 会话、聊天和录音是整理的主体，屏幕和浏览器只提供时间骨架（应用、标题、时长），上面的文字可以搜，但不参与整理。

截图只在内存里给识字用，从不保存。数据库加密存在本机。

## 开始使用

### Mac 端

需要 Apple 芯片的 Mac，系统 macOS 14 或更新。

1. 从 [Releases](https://github.com/JinSooo/tacit/releases) 里最新的“Tacit v<版本号> - Mac”下载 `Tacit-<版本号>.dmg`，打开后把 Tacit 拖进“应用程序”。
2. 从“应用程序”打开 Tacit。安装包没有经过 Apple 公证，第一次打开会被系统拦下：点“完成”，打开 **系统设置 › 隐私与安全性**，在页面下方的 Tacit 旁边点 **仍要打开**，输入密码。如果没有这个按钮，在终端运行 `xattr -dr com.apple.quarantine /Applications/Tacit.app` 后再打开。
3. 主窗口会自己打开，点 **开始记录**。后台服务会自动准备好，不需要用命令行。之后关掉窗口，Tacit 留在菜单栏继续记录；再从“应用程序”打开一次，窗口就回来。

时间线顶部的“准备清单”首次打开会自动展开，列出还没完成的几步，做完一项就少一项：

- **系统授权**：在清单里或 **设置 › 记录** 授予需要的权限。
- **整理模型**：在 **设置 › AI › 整理用的模型** 选择模型、点“测试连接”并点“保存”。默认用本机已登录的 Claude Code，只有 Codex 时会自动用 Codex，也可以直接填 API。
- **记录来源**：在 **设置 › 记录** 选择要记录什么。第一次开启录音时，会下载约 280 MB 的本机语音模型基础包。
- **连接 AI 工具（可选）**：在 **设置 › AI** 一键连接 Claude Code、Codex。密钥备份可在 **设置 › 通用 › 自动备份** 保存。

首次使用可看[试用说明](docs/zh/trial-guide.md)。遇到启动、记录或转写问题时，见[常见问题](docs/zh/troubleshooting.md)。

想加桌面小组件：在桌面空白处右键，选“编辑小组件”，搜索 Tacit。

### Windows 端

需要 Windows 10 或 11（x64）和 Microsoft Edge WebView2 运行时。安装包已自带本机后台服务及其运行时。

1. 从 [Releases](https://github.com/JinSooo/tacit/releases) 里最新的“Tacit v<版本号> - Windows”（或[官网下载页](https://tacit.jinso.top/zh/download/)）下载 `Tacit-<版本号>-setup.exe`。安装只对当前 Windows 账号生效，无需管理员权限。
2. 运行安装包。安装包没有 Windows 代码签名，SmartScreen 可能会拦下。确认文件来自 Tacit 的发布页，再按提示点 **更多信息 › 仍要运行**。
3. 从开始菜单打开 Tacit。时间线打开的同时，Tacit 会创建数据目录、准备加密数据库并启动本机后台服务。按 **准备清单** 到 **设置 › AI 模型** 配置整理模型，再到 **设置 › AI 工具** 连接 AI 工具。关掉窗口后，Tacit 仍在系统托盘运行。

Windows 电脑可以为其他设备提供后台，也可以用管理邀请加入已有后台。配对、数据源、微信对话和更新的操作见 [Windows 版 Tacit](docs/zh/windows.md)。

### Android 端

需要 arm64 手机，系统 Android 9 或更新。

1. 从 [Releases](https://github.com/JinSooo/tacit/releases) 里最新的“Tacit v<版本号> - Android”下载 `Tacit-<版本号>.apk` 并安装。
2. 首次打开点“开启”授权麦克风并开始录音；在 **设置 › 高级 › 语音转写**（模型没准备好时设置首页也会直接出现）下载本机语音模型，并试听确认一次“这是我”。
3. **配合电脑使用**：在 Mac 版 Tacit 的 **设置 › 设备**（Windows 版在 **设置 › 设备与连接 › 设备**）生成配对二维码，在手机 **设置 › 连接电脑** 扫码配对，即可加密同步转写并在手机上查看全天时间线（离家时也可经中转信箱同步）。
4. **单独使用**：不连接电脑时，录音和转写保存在手机加密库中，也可在 **设置 › 高级 › 手机对话总结** 可选配置 OpenAI 兼容接口为单场对话生成总结。更多说明见 [android/README.zh-CN.md](android/README.zh-CN.md)。

<details>
<summary><b>进阶：独立部署后台服务（Docker，可选）</b></summary>

后台默认随 Mac 应用在本机运行，不需要服务器。若希望在 Linux 服务器或装有 Docker 的 Windows 电脑上单独运行后台，可直接拉取随 Mac 版本同步发布的公开镜像 `ghcr.io/jinsooo/tacit-hub`（支持 `linux/amd64` 与 `linux/arm64`）。启动后在服务器上生成一次管理邀请链接，再到 Mac **设置 › 高级 › 后台服务**，在“远端后台”一行点“连接…”，粘贴即可切换。完整步骤见 [docs/zh/server-deployment.md](docs/zh/server-deployment.md)。

</details>

> [!NOTE]
> Tacit 通常每 15 分钟检查是否有内容需要整理，调用模型会消耗你的 API 额度或账号用量。你可以在 **设置 › 高级 › 整理**（Windows 在 **设置 › AI 模型**）调整润色与概述频率，并设置每日 token 用量上限；达到上限后当天自动暂停整理调用，草稿段照常出现。

## 连接 AI

Mac 在 **设置 › AI**、Windows 在 **设置 › AI 工具** 里一键连接 Claude Code、Codex 和 Claude Desktop（Mac 还支持 Antigravity）；其他支持 MCP 的 AI 工具，在同一页的“其他 AI 工具”里复制标准 MCP 配置填进去即可。连上后，AI 可以查当前项目的进展、查询历史，并在你要求时追加记录。

连上之后，可以直接这样问：

```text
昨天下午我主要在做什么？
这个项目上次定了哪些事，还有什么没做完？
把这次讨论的结论记到历史里。
```

AI 以读取为主，每次读取都留审计记录。往历史里补写内容只在你明确要求时发生，只追加、不修改，写入前会拦截密钥。

整理用的模型和 AI 工具可以分开选。支持 Anthropic、OpenAI 兼容接口、自定义服务地址，以及本机已登录的 Claude Code / Codex。

## 数据与隐私

> [!IMPORTANT]
> 数据保存在本机，不等于永远不离开本机。用云端模型整理时，相关文字会发给你配置的模型服务；AI 工具查询到的内容也会进入它的会话。Tacit 不收集遥测，也不提供云端托管。

- **加密存储**：数据库、原始音频和待发送记录都加密保存在本机，Mac 密钥在 macOS 钥匙串里，Windows 密钥由 Windows DPAPI 保护，Android 密钥由 Android Keystore 保护。密钥丢了，内容就无法恢复，记得做密钥备份。
- **不存截图**：截图只在内存里用来识字。原始音频默认保留 7 天，可以改天数；转写出的文字、事项和时间线不受这个期限影响。
- **录音**：只在本机转写。没有你声音的对话不转写，Mac 和 Windows 开会时例外。持续录音与会议转写请自行遵守当地法律法规并提前告知对话方。
- **私密内容**：标成 `private` 的记录不参加整理，也不出现在项目进展里；AI 主动查询时仍然能读到。
- **密钥拦截**：已知格式的密钥和令牌在写入前拦下，从不落盘，但识别不了所有格式的秘密。
- **检查更新**：Mac、Windows 和手机每天读一次官网的 `latest.json`，有新版本时在时间线顶部提示（Windows 点更新时还会读取 `windows-update.json` 校验签名并安装），设置里也能手动检查。这个请求不带 Cookie、不带任何本机信息，官网的托管方能看到请求来自哪个 IP。

<details>
<summary>采集过滤和其他细节</summary>

- 屏幕采集跳过主流密码管理器（如 Apple 密码、钥匙串访问、1Password、Bitwarden、LastPass、Dashlane、Proton Pass、KeePass / KeePassXC 等）；Windows 还会跳过密码框，含密码框的窗口不截图识字。
- 浏览器隐私窗口靠标题识别，部分浏览器或语言可能漏判，处理私密内容前请先暂停记录。
- 目前不能自定义排除哪些应用。
- 后台管理、网页和 MCP 只监听本机；配对手机等设备后，才会单独开放加密的局域网设备端口。
- 配对的设备分采集、查看、管理三级权限，在 **设置 › 设备**（Windows 在 **设置 › 设备与连接 › 设备**）里调整和移除；手机可在采集和查看权限间切换，默认查看（不能成为管理）。AI 工具用单独的受限身份，只能查询和追加，不能删除或改设置。其他设备远程删除别处的记录有上限，删得多要回到这台 Mac 上操作。
- 可以使用可选的公共 [中转信箱](docs/zh/android-and-sync.md)，也可以在 Mac 的 **设置 › 设备 › 中转信箱**（有第二台设备后显示）或 Windows 的 **设置 › 设备与连接 › 中转信箱** 填写自建信箱。信箱只暂存端到端加密消息，可见传输时间和大小。
- 添加本地[文件插件](docs/zh/plugins.md)：Mac 在 **设置 › 高级 › 从本地目录安装插件…**，Windows 在 **设置 › 数据源 › 添加数据源**。安装前核对可读取的文件或目录，确认后再启用。Windows 支持示例所用的文件读取接口和本机盘符路径。
- Mac 数据在 `~/Library/Application Support/tacit/`，Windows 数据在 `%LOCALAPPDATA%\tacit-data`，都不会进源码仓库。提交 Issue 时，请不要附上历史正文、密钥、音频或别人的隐私内容。

</details>

## 常见问题

<details>
<summary><b>和录屏回放类工具有什么不同？</b></summary>

Tacit 不保存截图，也不做画面回放。它关心的是“你做了什么、定了什么”：主要读 AI 会话、聊天和录音，整理成能点回原文的结论，再交给 AI 接着用。屏幕只提供时间和应用信息。

</details>

<details>
<summary><b>第一次打开为什么被系统拦下？</b></summary>

Mac 安装包用固定的自签名证书签名，没有经过 Apple 公证。旧版何时需要手动升级和重新授权，见 [Mac 升级说明](docs/zh/installation.md#mac)。Windows 安装包没有 Windows 代码签名，SmartScreen 可能会拦截提示；确认文件来自 Tacit 发布页后，选择 **更多信息 › 仍要运行** 即可。

</details>

<details>
<summary><b>不想用云端模型可以吗？</b></summary>

可以填写自己部署的 OpenAI 兼容接口。选择已登录的 Claude Code 或 Codex 时，由该工具按自己的设置调用模型。录音转写一直在本机完成。

</details>

<details>
<summary><b>支持 Intel Mac、Windows 或手机吗？</b></summary>

目前提供 Apple 芯片 Mac 版（macOS 14 或更新）、[Windows 10 / 11（x64）客户端](docs/zh/windows.md)，以及 Android 9 或更新的 arm64 手机客户端（本机录音转写、可选手机端 AI 总结、与电脑加密同步及查看时间线，见 [android/README.zh-CN.md](android/README.zh-CN.md)），各端安装包在 Releases 里单独发布。也可通过 Docker 在 Linux 或 Windows 上独立部署后台服务。Intel Mac 暂不支持，iOS 仍在调研中。

</details>

<details>
<summary><b>AI 会不会把我的记录改乱？</b></summary>

AI 只能读取和追加，不能修改或删除。AI 记错的地方，你可以在项目页或事项里改正；你写的内容优先于自动推断。

</details>

## 当前状态

以下几项仍在完善或尚未覆盖：

- 全天资源占用和记录准确率仍在持续优化；总结可能遗漏或理解偏差，重要结论请点回原文核对。
- 本地模型独立入口当前暂时收起。
- 文件类系统权限（如 Safari 历史）与首次打开的系统放行流程，尚需在更多开启 SIP 的全新 Mac 环境中进一步覆盖验证。
- 目前开发重点是 Mac 和 Android。[Windows 客户端](docs/zh/windows.md)以 x64 安装包（`Tacit-<版本>-setup.exe`）在 Releases 单独发布。
- Android 客户端（含 HPKE 加密配对、局域网与中转信箱同步、可选单场 AI 总结与查看时间线）安装包 `Tacit-<版本>.apk` 在 Releases 里单独发布，只支持 arm64 手机。
- 后台服务也可单独部署到 Linux 服务器或装了 Docker 的 Windows 电脑（公开镜像 `ghcr.io/jinsooo/tacit-hub`，步骤见 [docs/zh/server-deployment.md](docs/zh/server-deployment.md)），这是可选形态：在服务器上用一行命令生成管理邀请链接，再到 Mac 的“设置 › 高级 › 后台服务”，在“远端后台”一行点“连接…”，粘贴即可切换。

## 更新与卸载

**更新**：Mac 和 Windows 的时间线出现新版提示时，点 **更新**。Tacit 会下载、验证、安装并重新打开。旧版 Mac 何时需要手动换 DMG、重新授权，见 [Mac 升级说明](docs/zh/installation.md#mac)。Android 可以点首页的更新提示，或在设置底部点 **检查更新**。Tacit 核对下载文件后会打开系统安装器。也可以下载官方 APK 覆盖安装。

**卸载**：Mac 端在终端运行下面这行，它会问你要不要一并删除数据。Windows 端在已安装应用列表中找到 Tacit 并选择**卸载**，数据目录（`%LOCALAPPDATA%\tacit-data`）会保留在电脑上。

```sh
sh /Applications/Tacit.app/Contents/Resources/uninstall.sh
```

## 开发

| 目录 | 内容 |
| --- | --- |
| `collector/` | Swift / SwiftUI 菜单栏应用、采集、录音、本地转写和桌面小组件 |
| `windows/` | Tauri（Rust + React）Windows 桌面应用、采集、录音、本机转写与微信对话读取 |
| [`hub/`](hub/README.zh-CN.md) | Bun 后台服务、加密数据库、整理任务和 AI 接口（MCP） |
| `android/` | Kotlin Android 客户端（本机录音转写、可选单场 AI 总结、HPKE 加密同步与时间线查看） |
| `relay/` | 中转信箱服务，只经手端到端加密密文，支持 Cloudflare Workers 或 Docker（见[部署说明](relay/README.zh-CN.md)） |
| [`web/`](web/README.zh-CN.md) | 网页状态页 |
| `site/` | 官网 [tacit.jinso.top](https://tacit.jinso.top/zh/)，零依赖静态页，见[部署说明](site/README.zh-CN.md) |
| `packages/`、`plugins/`、`schema/` | 共享记录类型、内置数据源与跨端测试样例 |

<details>
<summary>从源码安装</summary>

需要完整的 Xcode（Swift 6 及以上，含 `actool`）和 [Bun](https://bun.sh)。先打开一次 Xcode 装好组件，只有 Command Line Tools 不够编译应用资源。

```sh
git clone https://github.com/JinSooo/tacit.git
cd tacit
bun install --frozen-lockfile
./install.sh
```

`./install.sh` 在本机构建、签名并装进“应用程序”，然后执行和安装包第一次打开时相同的准备流程；重复运行就是升级，`./uninstall.sh` 卸载。

</details>

<details>
<summary>测试</summary>

在仓库根目录运行：

```sh
bun run verify

# 需要先准备安装脚本下载的本机音频库
python3 scripts/guarded-run.py --memory-mb 8192 --seconds 900 -- collector/swift.sh test -j 2
./scripts/export-icons.sh --check
```

测试只用合成记录和临时数据目录。`./install.sh` 会改动本机安装和后台服务，不要把它当作测试命令。

</details>

更多文档：[Windows 版指南](docs/zh/windows.md) · [设计与验收](docs/design.md) · [安装与发布](docs/zh/installation.md) · [接口契约](docs/contracts.md) · [界面规范](docs/ui.md) · [插件开发](docs/zh/plugins.md) · [性能采样](scripts/performance-sampling.md)

## 许可证

代码采用 [MIT License](LICENSE)。第三方依赖、字体和下载的模型遵循各自的许可证；内置 Phosphor 字体的许可证见 [资源目录](collector/Resources/Phosphor/LICENSE)。
