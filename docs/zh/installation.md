<!-- source: docs/installation.md @ b535174a990189296dccdbcbc91bb10e86ebe507 -->

[English](../installation.md) | 简体中文

# 安装、后台服务与发布

安装应用请看 [Mac 快速上手](trial-guide.md)、[Windows 使用指南](windows.md)或 [Android 上手](android-and-sync.md)。已有旧版，先看[如何升级](changelog.md#如何升级)。下文面向从源码构建、排查安装问题和发布版本的维护者。

## 应用包里有什么

`Tacit.app` 自带后台需要的一切，运行不依赖源码目录，也不需要用户自己装 Bun：

| 位置 | 内容 |
| --- | --- |
| `Contents/MacOS/Tacit` | 菜单栏应用（采集端） |
| `Contents/Frameworks/libtacit_mac_ui.dylib` | 桌面界面的 NSH 引擎及内嵌字节码。界面关闭后后台仍独立运行。 |
| `Contents/MacOS/ra-audio-worker` | 本机转写进程 |
| `Contents/Helpers/Tacit` | 后台运行时（Bun），来源须为 Bun 官方签名版本，拷入后改名并用本应用证书重签，沿用原有权限；系统“后台运行”提示因此显示 Tacit |
| `Contents/PlugIns/TacitWidget.appex` | 中号和大号桌面小组件，与主应用使用同一张证书签名 |
| `Contents/PlugIns/TacitShare.appex` | 共享菜单里的入口，接收从微信转发的聊天，与主应用使用同一张证书签名 |
| `Contents/Resources/runtime/` | 后台服务、整理、内置数据源和网页的固定快照 |
| `Contents/Resources/uninstall.sh` | 卸载脚本 |

Mac 卸载默认保留本机数据和钥匙串密钥。从 Mac 0.36.1 起，只有在你确认删除本机数据且删除钥匙串项目出错时，卸载器才会提示部分密钥可能还在。收到提示后，请打开「钥匙串访问」，检查 `tacit` 和 `record-anything` 下的数据库密钥和音频密钥。

## 首次打开与升级后打开

应用必须从“应用程序”（`/Applications` 或 `~/Applications`）打开。从安装盘或被系统临时挪动的位置打开时，只提示用户拖进“应用程序”并退出，不注册任何后台服务。

每次从“应用程序”打开，应用都在后台运行一次 `bun runtime/hub/src/cli.ts setup --app <应用路径>`，输出写到 `logs/setup.log`（`hub/src/setup.ts`）：

- 应用路径或构建号与 `app-setup.json` 记录的不同（首次打开、升级）时完整准备：创建数据目录，在钥匙串里创建或读取数据库密钥并试开数据库，更新 `collector.json`，并将已连接的 Claude Code、Codex 迁到新路径。
- 写三个 LaunchAgent：`top.jinso.tacit.hub`、`top.jinso.tacit.distill` 和 `top.jinso.tacit.collector`。内容有变化或刚完整准备过时，重启后台服务和整理，等后台健康检查通过；没有变化时什么都不做。
- 后台服务和整理的 PATH 先取用户登录 shell 的 PATH，再补常见位置，用来找到本机已登录的 `codex`、`claude`。优先用稳定的同名入口，CLI 升级只改链接目标时不用重新准备。后来才装 CLI 的，重新打开 Tacit 即可。
- 关闭登录启动时，启动项保存在数据目录的 `launch-agents/`，升级沿用这个选择。

整理进程通常每 15 分钟检查是否有待处理内容，异常退出后由 launchd 重新拉起，重启间隔至少 60 秒，以后台、低优先级 I/O 和 Nice 10 运行。日志在 `~/Library/Application Support/tacit/logs/`。模型配置位于数据目录的 `models.json`；文件不存在时默认使用本机已登录的 Claude CLI（minute 用 haiku，hour、day 用 sonnet）；如果这台 Mac 上只装了 Codex 没有装 Claude Code，准备阶段会自动改用 Codex。CLI 的登录由各自管理，Tacit 不读取它们的令牌。

后台联网（调用模型、下载语音模型、中转同步）会自动使用 macOS 的 HTTP/HTTPS 系统代理，不需要在终端里另设代理。PAC 自动代理暂不支持，遇到时请在代理软件里改用“系统代理/全局”或 TUN 模式。

后台服务在开始监听前失败时，数据目录里的 `hub-startup-error.json` 会记录失败时间、错误码和说明，监听成功后删除。准备日志 `logs/setup.log` 达到 5 MiB 时轮转，保留最近两份副本。

## 语音模型

第一次开启录音时，应用调用 `cli.ts audio-models` 把约 280 MB 的语音模型基础包下载到数据目录的 `models/`，逐个校验 sha256 后再放进去（`hub/src/audio-models.ts`）。每个文件都有三个内容完全相同的来源：ModelScope（国内直连快）、项目自己的 GitHub Release 副本（`models-v1`），以及 `sherpa-onnx` 的 GitHub Release（VAD、声纹）或 Hugging Face（SenseVoice）。下载前先向每个来源取一小段测速，从最快的下载，失败或校验不符再换下一个；都不行时最后才从 GitHub 下载约 1GB 的整包取出。下载失败的，录音状态里会显示原因，60 秒后随下一次启动录音重试。

## 从源码安装

从源码构建需要 Xcode 命令行工具、Bun 和 Rust。用 `cd collector && ./swift.sh build` 编译，首次构建会安装界面依赖并按锁定版本准备 NSH 工具链。测试使用 `./swift.sh test`。下载安装包的用户无需安装开发工具。

`./install.sh` 准备推理库（`scripts/fetch-audio-lib.sh`）、构建网页、构建并签名应用、装进“应用程序”，然后运行同一个 `setup`，并额外启动菜单栏应用。升级前会校验签名并在数据目录的 `install-rollback` 暂存原应用包、启动项和采集端配置。

升级时暂存已有的 Tacit 应用包。切换或后台准备失败时恢复原应用和启动项，并尝试重新加载原先运行的任务。

不希望整理自动运行时执行 `RA_NO_DISTILL=1 ./install.sh`：停用整理并记住这个选择，之后打开应用也不会加回来。再运行一次不带这个变量的 `./install.sh` 即可恢复。

## 桌面小组件

从“应用程序”打开 Tacit 后，在桌面空白处右键选择“编辑小组件”，搜索 Tacit 并添加“Tacit 时间线”。点击小组件应打开当日时间线。主程序在启动、唤醒、记录变更和每 10 分钟检查一次当天整理结果，变化时刷新小组件。

主程序把中号和大号小组件所需的活动时段和最近几段（大号展示四至五段）写到 `~/Library/Application Support/tacit/widget/today.json`，有当天概述时也会一起写入。该目录只给小组件沙盒授予只读访问。跨天后小组件切到新的一天，主程序在零点或重新运行时移除旧文件。卸载时即使保留历史记录也会清理该目录。

在开启 SIP 的全新机器上验证小组件时，先确认今天的时间线上有一段活动，再从图库添加小组件。确认首次添加与后续刷新均不弹出“访问其他 App 的数据”授权，显示的内容与当天时间线一致，并核对点击跳转和跨天清理。

## 发布安装包

Mac、Android 和 Windows 各自发版、各有自己的版本号，哪端有改动就只发哪端。Mac 安装包里带着后台服务（含服务端 Docker 形态），两者算一端。Mac、Windows 和 Android 靠设备协议（`docs/contracts.md` 第 6 节的 `v`）兼容，应用版本号不必对齐；协议有不兼容的改动时，在 Release 说明里写明需要的对端最低版本。

更新脚本从 GitHub 下载本次发布的安装包和对应的 `.sha256` 或 `.sig` 文件，逐一与本地文件比对。Mac 和 Windows 还会用应用内置的公钥验证更新签名。任一检查失败，脚本都会在上传国内副本、修改官网文件之前停止。

| 平台 | 版本与链接来源 |
| --- | --- |
| Mac | `site/src/latest.json` 提供 `mac.version` 和 Release 页面地址 `mac.url`，下载按钮直接指向这个 Release 上的 `Tacit-<版本号>.dmg`。`site/src/appcast.json` 生成应用内更新读的 `appcast.xml`，版本号必须相同。 |
| Windows | `site/src/latest.json` 提供 `windows.version` 和 Release 页面地址 `windows.url`，下载按钮直接指向这个 Release 上的 `Tacit-<版本号>-setup.exe`。`site/src/windows-update.json` 提供应用内更新读的签名清单，版本号必须相同。 |
| Android | 下载页和手机共用 `site/src/latest.json` 的 `android.version` 和 `android.apk`。打包时先核对 APK 内的版本和 `android/app/build.gradle.kts` 是否一致。 |
| Docker | Mac 发布标签会触发镜像构建。确认镜像可用后，把 `hub/compose.yaml` 中的默认版本更新为 `site/src/latest.json` 的 `mac.version`。 |

上传安装包后，先运行对应平台的更新脚本，再运行 `bun site/build.ts`。中英文页面都使用已发布的版本，准备下一版时原有下载链接仍可用。

### 应用发布说明

标题统一写成 `Tacit v<版本号> - <平台>`，平台用 `Mac`、`Windows` 或 `Android`。发布 1.0.0 等正式版时，不勾选 **Pre-release**。下方命令会先核对 GitHub 上是否已有对应标签。仓库的 **Latest** 标记留给 Mac，三个客户端各自查询更新。发布预览版时，把命令中的 `--latest` 或 `--latest=false` 换成 `--prerelease --latest=false`。模型下载包（`models-v<N>`）沿用自己的命名方式。

传给 `--notes-file` 的 Markdown 文件先写英文，再写中文。两种语言逐条对应，顺序相同。每条写清用户在什么场景下会看到什么变化，只有一项修复就写一条。每种语言的末尾都写明上一版用户该怎样安装或升级。如果更早的版本需要手动升级，写清版本分界和安装包的完整文件名。

以虚构的 Windows 版本 `Tacit v1.2.3 - Windows` 为例，正文可照这个格式写。

```markdown
## What's new

- Opening a search result now takes you to the matching message.

To upgrade from 1.2.2, run `Tacit-1.2.3-setup.exe` from this release.

---

## 更新内容

- 点开搜索结果，现在会直接跳到匹配的那条消息。

从 1.2.2 升级时，下载并运行本页的 `Tacit-1.2.3-setup.exe`。
```

发布后回读 GitHub 上的标题和正文，核对两种语言的内容，并确认文中提到的安装包文件名与附件一致。

### Mac

1. 改版本号：`package.json`、`collector/build.sh` 的 `CFBundleShortVersionString`、`hub/src/agent-cli/mcp.ts` 的 serverInfo（以及对应测试）；`scripts/release-version.test.ts` 检查这几处一致。`site/src/latest.json` 的 `mac` 条目这一步不动，第 4 步再改。提交并打 `mac-v<版本号>` tag。
2. 在已配置代码签名证书、应用内更新钥匙 `~/.config/tacit/sparkle-ed25519.key`、装了 [uv](https://docs.astral.sh/uv/) 的 Mac 上运行 `scripts/release-dmg.sh`（安装盘窗口布局由 `uvx` 临时拉取固定版本的 dmgbuild 写入）。它只在干净工作区、tag 指向当前提交时构建，输出 `dist/Tacit-<版本号>.dmg`、`.sha256` 和 Sparkle 签名 `.sparkle`，并从挂载的安装包里校验签名、自带运行时和更新钥匙。`collector/build.sh` 把构建时间（UTC，14 位数字）写进 `CFBundleVersion`，提交号写进 `TacitCommit`。Sparkle 不会安装 `CFBundleVersion` 不比已装版本大的应用，所以脚本也核对这个格式。
3. 推送 tag，建 Release 并上传这两个文件：`gh release create mac-v<版本号> dist/Tacit-<版本号>.dmg dist/Tacit-<版本号>.dmg.sha256 --verify-tag --latest --title "Tacit v<版本号> - Mac" --notes-file <说明>`。
   推送 `mac-v<版本号>` tag 会触发 `.github/workflows/hub-image.yml`，把同一份后台代码的服务端镜像推到 `ghcr.io/jinsooo/tacit-hub:<版本号>` 和 `:latest`；在 Actions 里确认它跑通。
4. 安装包上传到 Release 后运行 `bun scripts/publish-mac-update.ts`。脚本核对安装包后，把 `site/src/latest.json` 的 `mac` 条目和 `site/src/appcast.json` 改成新版本。提交后构建并部署官网（步骤见[官网说明](../../site/README.zh-CN.md)）。
   已安装的 Tacit 每天读一次 `https://tacit.jinso.top/latest.json`，比自己新就在时间线顶部提示“可以更新了”；设置“通用”的版本行也能手动检查。请求不带 Cookie 和本机信息，失败时不提示。点“更新”交给 [Sparkle](https://sparkle-project.org)：它读 `appcast.xml`，下载安装包，用应用里的公钥核对签名，替换应用并重新打开。0.7.4 及更早的版本没有 Sparkle，仍然打开下载。

从 0.7.10 或更早版本首次升级到 0.8.0 或以上版本时，请下载 DMG，退出 Tacit，再替换「应用程序」里的旧版。重新打开后，按提示重新授予用到的采集权限。之后可以继续在应用内更新。

### Windows 发版步骤

1. 把 `windows/src-tauri/tauri.conf.json`、`windows/package.json` 和 `windows/src-tauri/Cargo.toml` 的 `[package]` 段改为同一个版本，同步更新 `windows/src-tauri/Cargo.lock` 里的 `tacit` 版本。提交并打 `windows-v<版本>` tag。
2. 在 Windows x64 打包机上安装 Visual Studio 2022 生成工具，选中**使用 C++ 的桌面开发**，安装 Windows SDK、CMake 和适用于 Windows 的 C++ Clang 工具（ClangCL）。再准备 Rust MSVC 工具链、Git 和 Bun 1.4.5 或更高版本。Windows 界面构建使用 `windows/scripts/nsh.ts` 指定版本的 NSH CLI。若本机没有这个版本，构建脚本会用 `curl` 从 GitHub Releases 下载 SDK，校验后用 `tar` 解压。在干净的发版工作区里用 PowerShell 运行下方命令。把尖括号和里面的内容换成实际版本号。

   ```powershell
   bun scripts/release-windows.ts <版本> --sign-on-mac
   ```

   脚本会校验录音组件，打包后台服务和固定版本的 Bun，输出安装包的 SHA-256。把生成的 `.exe` 原名复制到 Mac 上同一提交的 `dist/windows/`。核对 SHA-256 与打包机一致后，在 Mac 上用 Tauri 为安装包签名。

   ```sh
   cd windows
   bun install --frozen-lockfile
   shasum -a 256 "../dist/windows/Tacit-<版本>-setup.exe"
   bun x tauri signer sign -f "$HOME/.config/tacit/tauri-updater.key" "../dist/windows/Tacit-<版本>-setup.exe"
   cd ..
   ```

   安装包旁边会生成同名 `.exe.sig` 文件。带 `--e2e` 的构建只用于隔离测试，不能发布。
3. 推送 tag，在 GitHub 创建 Release 并上传这两个文件，保留原文件名。标题用 `Tacit v<版本> - Windows`。

   ```sh
   gh release create windows-v<版本> dist/windows/Tacit-<版本>-setup.exe dist/windows/Tacit-<版本>-setup.exe.sig --verify-tag --latest=false --title "Tacit v<版本> - Windows" --notes-file <说明文件>
   ```

4. 在 Mac 的仓库根目录运行下方命令。脚本使用同目录中的安装包和签名校验 GitHub 文件，发布并校验魔搭副本。两个文件都在 `dist/windows/` 时，可以省略签名文件路径。

   ```sh
   bun scripts/publish-windows-update.ts <版本> "<签名文件路径>"
   ```

   脚本核对安装包后，更新 `site/src/latest.json` 的 `windows` 条目，并写入 `site/src/windows-update.json`。提交后运行 `bun site/build.ts`，再部署官网。部署后检查 `/latest.json` 和 `/windows-update.json` 中的 Windows 版本一致，并确认更新清单指向这次发布的安装包。[官网部署说明](../../site/README.zh-CN.md)

更新私钥保存在 Mac 的 `~/.config/tacit/tauri-updater.key`，请另存一份离线备份。私钥不提交到 Git。签名密钥要与已安装版本内置的公钥配对，应用内更新才能通过验证。

### Android

1. 改 `android/app/build.gradle.kts` 的 `versionName`，把 `versionCode` 加 1。提交并打 `android-v<版本号>` tag。
2. 在已配置 Android 正式签名钥匙的环境下运行 `scripts/release-apk.sh`，前提条件同上，输出 `dist/Tacit-<版本号>.apk` 和 `.sha256`，只打 arm64-v8a。
3. 推送 tag，创建 Release 并上传两个文件。

   ```sh
   gh release create android-v<版本号> dist/Tacit-<版本号>.apk dist/Tacit-<版本号>.apk.sha256 --verify-tag --latest=false --title "Tacit v<版本号> - Android" --notes-file <说明>
   ```

4. 确认 GitHub 上能下载 APK 后，运行 `bun scripts/publish-android-update.ts`。脚本会核对 APK 和校验文件，再把版本、下载地址和 SHA-256 写入 `site/src/latest.json`。提交后构建并部署官网，核对中英文下载页都能直达 APK，线上 `/latest.json` 里的校验值也与安装包一致。

   手机每天检查一次更新。有新版时，时间线顶部会提示「可以更新了」。录音有问题时会先提示录音问题。也可以在 **设置 › 软件更新** 点 **检查更新**。检查请求不带 Cookie 和本机信息。Tacit 下载并核对 APK 后会打开 Android 安装器。如果更新清单缺少可用的 APK 地址或校验值，会打开发布页供手动下载。

> 签名一致性说明：macOS 用户授予的辅助功能、录屏、麦克风等系统权限绑定在固定的自签名代码签名证书上；Android 覆盖升级同样依赖同一把正式签名钥匙。证书和签名钥匙需妥善离线备份，缺失时发布脚本会直接失败而不会自动新建。未配置正式 Android 钥匙的机器，调试构建会自动退回 Android 默认调试钥匙。
