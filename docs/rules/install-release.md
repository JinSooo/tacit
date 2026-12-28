---
paths:
  - "install.sh"
  - "uninstall.sh"
  - "scripts/release-*"
  - "scripts/publish-*"
  - "scripts/mac-app.sh"
  - "scripts/dmg-*"
  - "scripts/dev-cert.sh"
  - "scripts/latest-json.ts"
  - "scripts/fetch-sparkle.sh"
  - "scripts/sparkle-public-key.ts"
  - "scripts/stage-runtime.ts"
  - "scripts/windows-release.ts"
  - "site/**"
  - ".github/workflows/**"
  - "hub/src/setup.ts"
  - "hub/src/supervisor.ts"
  - "hub/src/relocate-install.ts"
  - "hub/Dockerfile"
  - "collector/Sources/Collector/AppSetup.swift"
  - "collector/Sources/Collector/Viewer/SetupViews.swift"
  - "collector/Sources/Collector/Viewer/UpdateNotice.swift"
  - "collector/Sources/CollectorCore/AppPlacement.swift"
  - "collector/Sources/CollectorCore/LoginStartup.swift"
  - "collector/Sources/CollectorCore/InstanceLock.swift"
  - "collector/Sources/CollectorCore/LaunchWindowPolicy.swift"
  - "collector/Sources/CollectorCore/LegacyMigration.swift"
  - "collector/Sources/CollectorCore/LocalServiceStartupPolicy.swift"
  - "collector/Sources/CollectorCore/UpdateManifest.swift"
  - "docs/installation.md"
  - "docs/zh/installation.md"
  - "docs/server-deployment.md"
  - "android/app/build.gradle.kts"
  - "android/app/src/main/java/top/jinso/tacit/data/UpdateCheck.kt"
  - "windows/src-tauri/tauri.conf.json"
  - "windows/src-tauri/windows/**"
  - "windows/src-tauri/src/updater.rs"
  - "windows/src-tauri/src/autostart.rs"
  - "README*.md"
  - "docs/mac-developer-id.md"
  - "LICENSE"
  - "scripts/worktree-links.sh"
  - "android/app/src/main/assets/licenses/**"
---

# 安装、更新、发版与官网

创建发版 worktree 时查 `docs/worktrees.md`。处理旧来源的升级或恢复时查 `docs/rules/capture.md` 的「停止采集的来源」。

- README、官网与 GitHub 简介不再标注“开发预览”（2026-11-26 用户确认），仍如实说明已知限制，不把长期验收缺口写成已完成。
- 给用户的是一个安装包：GitHub Release 挂 `Tacit-<版本>.dmg`，拖进“应用程序”即可，用户不需要 Xcode、Bun 或命令行；后台运行时（Bun）和后台服务快照都在应用包里，首次打开由应用自己完成准备。源码 `./install.sh` 只给开发者，和安装包走同一套准备流程。安装包始终用同一张自签名证书签名，保证升级后系统权限不丢；发布步骤见 `docs/zh/installation.md`。Android 安装包 `Tacit-<版本>.apk` 只打 arm64-v8a，始终用同一把正式钥匙签名。Windows 发布 x64 NSIS 安装包 `Tacit-<版本>-setup.exe` 和同名 `.sig`。更新签名密钥单独备份。安装包尚无 Windows 代码签名，安装指南要说明 SmartScreen 提示和来源核对方法。
- Mac、Windows 和 Android 各自发版，版本号独立。发版前逐端核对改动和验证结果，只发本次有改动的端。跨端兼容看设备协议版本。标签分别为 `mac-v<版本>`、`windows-v<版本>`、`android-v<版本>`，Release 标题用 `Tacit v<版本> - <平台名>`。（2026-12-21 按用户确认的 Windows 开发范围整理）
- 1.0.0 是首个正式版。Mac、Windows 和 Android 使用各自的平台标签，创建正式版时不勾选 Pre-release。只有明确发布预览版时才勾选。（2026-12-28 用户确认正式版方向）
- 官网在仓库的 `site/` 目录（https://tacit.jinso.top ），构建和说明见 `site/README.zh-CN.md`。
- 官网与 README 先让访客看到一条决定和可核对的原话，再说明接入支持 MCP 的 AI 工具后可以继续工作。是否查询由工具决定。演示同一件事，从时间线、原始对话到搜索和查询依据都用同一组虚构记录。文案、发布说明与截图按已发布版本核实，未发布行为明确区分。GitHub 介绍中文在前，英文在后。（2026-12-12 用户确认方案，沿用 2026-12-08 的 MCP 定位）
- 官网先让不接 Agent 的人看懂能记什么、怎样自己搜回原话，再用同一件事演示接入 Agent 后怎么继续。首屏保留换个对话接着做的例子，回答里的细节能点回原话。涉及先提议、后确认的决定，两句放在一起核对。（2026-12-14 用户确认文案方向，沿用 2026-12-13 用户选定的演示）
- 官网定位为「给你和 Agent 的个人上下文」。接入后能主动查记录的工具称为 Agent，记录来源「AI 对话」和应用里的「设置 › AI」沿用原名。首页用交织流动的细线随机带出同一件事的时间线原话，保留来源和时间。悬停能查看，手机可点选。不按时间刻度排成固定几栏（2026-12-12 用户纠正）。保留左细右展的原波形，细线和高亮一律从左往右流，越靠右的记录时间越晚。首页不放暂停按钮，点击或轻点波形只切换原话，不暂停播放（2026-12-13 用户确认）。避免用具体聊天品牌和提问教程做开场。保留一笔圆相。图标、标题、深浅色与首屏交互按下方新版设计。Mac 和 Android 单独使用、配对共享时间线三条路都要能找到。文档先给安装后第一次回看的步骤，30 秒是快速阅读的目标，下载和模型准备没有耗时承诺。Windows 与部署放进阶。（2026-12-12 用户确认首页定位和悬停查看时间线，替代首页首屏展开当天页、手机只放转写截图的方案）
- 官网与文档默认浅色，保留手动主题选择。界面留白取 4px 倍数，含小间距。中英文文档用对应语言的真实界面。README 只放一张真实 Mac 主图，小屏取同一张图的原话局部，分别适配浅色与深色。两端独立发版，不放版本徽章。分享卡与官网同源，1200×630 比例，不透明直角。以上替代原先的跟随系统主题、README 双栏网页示意图和小间距例外。（2026-12-12 用户确认）
- 2026-12-27 用户要求首页让人一眼看懂产品，重做品牌和夜间配色。新版用「声环」串起一次检索，读者可直接选一句话，用其中的词找到原文，再看 AI 引用的证据。标题用系统无衬线体，链接用朱橙色，搜索命中用琥珀色。配图和验收步骤见 [官网说明](../../site/README.zh-CN.md)。（Codex 设计，替代之前的宋体、铜绿与湖景方案）
- 官网按读者语言打开，手动切换优先，其次看浏览器语言，爬虫不跳转。切换到另一种语言的同一页、同一节。错误地址返回带恢复入口的 HTTP 404。（2026-12-07 至 12-11 用户确认，2026-12-12 确认保留章节）
- 官网首页提供 Mac 和 Android 主下载入口。下载页的“其他版本”提供 Windows 安装包、更新说明和自建服务端。介绍平台时写清支持的系统和硬件要求。（2026-12-06 用户同意下载布局，2026-12-21 用户确认 Windows 继续开发）
- 中枢默认在 Mac 上和采集端同机运行。也可以单独部署成服务端（Docker 单容器，`RA_HUB_MODE=server`）：只用 API 模型，不开本机管理端口，首台管理设备在服务器上用命令行配对，部署说明见 `docs/zh/server-deployment.md`。服务端是可选的部署方式，README 不首推。（2026-11-19 Claude 决定，2026-11-23 实施服务端形态）Mac 只出一个安装包，后台随包附带、首次打开默认在本机启动；要用自己服务器上的后台，在“设置 › 数据与维护 › 后台服务”里切换，不另出不带后台的版本、也不在首次打开时让人二选一（2026-11-26 用户确认，理由是后台专用部分压缩后只有约 3 MB，Bun 运行时不带后台也要用，按需下载会多出断网、校验和下载慢的失败点；绝大多数用户没有服务器，首次就问只多一道题）。服务端镜像随 Mac 版本推到 `ghcr.io/jinsooo/tacit-hub`，公开可拉。
- 安装把后台服务、整理、内置插件和网页资源放到应用包内的固定运行目录；升级同步更新已连接 AI 工具的路径，运行不再依赖源码工作区。（2026-11-13 确认）
- 暂时没有 Apple 开发者账号：用固定的自签名证书签名。（原文未注明日期）2026-12-12 用户决定先不买，保持自签名；以后购买后的切换与验收步骤见 `docs/mac-developer-id.md`。
- 登录自启控制采集、保存和整理整套服务，关闭不打断本次使用，手动打开仍能工作，升级保留选择。数据源默认展示分类总览、开关和运行状态，停用时仍可配置。（2026-11-12 确认）总览分两组：“对话”（AI 会话、微信、录音）在前，“电脑上的活动”（屏幕、截图识字、浏览器）在后，和来源角色一致（2026-11-25 Claude 决定，起因是删掉 Git 等来源后“开发活动”只剩一项）。
- 首次上手（2026-11-25 用户确认，起因是准备发给朋友试用）：用户自己打开（首次安装、升级、退出后再开）时主窗口自己出来；登录自启和开机“重新打开窗口”恢复不弹窗。两者走同一条系统启动路径、分不出来，按离登录是否满 90 秒区分（虚拟机实测）。准备清单里整理失败时按错误类别写出原因和下一步（没装 Claude Code / Codex、密钥、额度、网络等），设置页和连接测试同用这套说法，不显示错误码。试用者说明见 `docs/zh/trial-guide.md`。
- 首次准备不卡人（2026-11-27 Claude 决定，用户同意，起因是朋友试用时只看到“退出码 1”“命令行工具调用失败”这类说法、没法往下走）：还没有模型设置时，首次准备按本机探测结果选整理模型：有 Claude Code 用它，没有但有 Codex 就用 Codex，都没有就在准备清单里直接说，不让人等第一轮整理；已有设置不覆盖。默认端口被占时自动换一个空闲端口，用户固定过的端口不动。准备清单有未完成项时默认展开，手动收起后记住；后台还在准备时显示“正在准备后台服务…”，失败时写原因和“重新准备”，不显示退出码；刚打开一分钟内采集端同样不报连不上。缺的权限逐项给按钮，辅助功能被拒过就直接打开系统设置；完全磁盘访问只用来读 Safari 记录，在清单里标为可选、不挡清单完成，并先说明打开后系统会让 Tacit 重新打开。这台 Mac 从没完成过首次准备时（含刚完成 5 分钟内、授完全磁盘访问被系统要求重开），不论离登录多久都弹主窗口（虚拟机实测登录后马上打开时窗口不出来）；准备过的老用户仍按 90 秒规则，清单里没做完的可选步骤不触发弹窗。刚开机后台起得慢时，首次准备最多等 60 秒；判成“没起来”之后后台又自己起来了，就自动把剩下的准备做完，不留过时的失败提示。打包版放在“应用程序”以外的任何位置打开，都先请用户移进“应用程序”。
- 采集端待命接手（2026-11-25 用户确认修，Claude 定方案）：用户手动打开 Tacit 且开着登录启动时，同时让 launchd 起一份待命实例，等单实例锁；在跑的那份崩溃就立刻接手（不弹窗），正常退出（菜单退出、关机注销）留下退出记号，待命实例看到后跟着退出、不再拉起。起因是安装包首次打开只写好登录启动定义，下次登录前崩溃就没人拉起。刚打开的一分钟里后台还没起来时，查看窗口安静等待，不先报“连不上”。
- 安装盘窗口（2026-11-25）：640×400 小窗口，左 Tacit、右“应用程序”，暖白底上一支淡暖灰箭头，不写字；深色模式下图标名仍可读（虚拟机实测）。由 `scripts/release-dmg.sh` 用固定版本的 dmgbuild 生成。
- 检查更新（2026-11-25 用户确认，2026-11-26 扩到 Android 并加手动检查，2026-11-30 Android 改为应用内更新）：Mac、Android、Windows 每天读一次 `https://tacit.jinso.top/latest.json`（各读自己的条目），比自己新就在时间线顶部提一行“可以更新了”，可更新或跳过这个版本。三端均在应用内完成更新：Mac 交给 Sparkle 读官网 `appcast.xml`、验 EdDSA 签名并替换重开（Sparkle 自己不定时检查、不主动弹窗；签名钥匙 `~/.config/tacit/sparkle-ed25519.key` 备份在“Tacit 签名钥匙备份”，丢了只能让用户手动下载一次带新公钥的版本）；Windows 交给 Tauri 更新器读官网 `windows-update.json`、验 minisign 签名后被动覆盖安装并重开；Android 读 `latest.json` 里 `android` 条目的 `apk` 与 `sha256`（缺项时退回打开 Release 页面），在应用内下载 APK、核对 SHA-256 后经 `FileProvider` 拉起系统安装器原地升级，仅在首次安装未授“允许安装未知应用”时引导系统设置、返回后自动继续安装，升级完成后自动清理缓存的旧安装包。手机页首只出一行，录音问题优先，没问题时才出更新。Mac 和 Windows 在设置的“通用”里检查更新，Android 在设置首页的“软件更新”里检查更新。结果显示在原处（已是最新 / 暂时连不上 / 直接点击更新到新版本），手动检查也会显示已跳过的版本。请求不带 Cookie 和本机信息，不算遥测，README 隐私一节写明托管方能看到 IP。各端安装包上传到 Release 后分别由 `scripts/publish-mac-update.ts`、`scripts/publish-android-update.ts`、`scripts/publish-windows-update.ts` 更新 `site/src/latest.json` 及对应清单，官网在 Release 上传后再部署。官网所有下载按钮直接下载安装包文件，不先跳 GitHub 发布页（2026-11-26 用户确认）。
- 用户可见的应用名统一为 Tacit，每日回顾不加系统通知。（2026-11-16 确认）在 AI 工具里登记的服务名、项目进展的开头和密钥备份标题也叫 Tacit / `tacit`，升级时自动迁移旧名称。（2026-11-19 用户确认）底层标识也全面统一为 `top.jinso.tacit` / `tacit`（Mac 包标识 `top.jinso.tacit`、小组件 `top.jinso.tacit.widget`、后台任务 `top.jinso.tacit.{hub,distill,collector}`、开发签名证书 `Tacit Dev`、Mac 数据目录 `tacit`、钥匙串 service `tacit`，与 Android / Windows 一致）：升级时停稳旧后台并原子迁移旧数据目录 `record-anything`、复制旧偏好设置、清理旧 LaunchAgent，钥匙串双读 `tacit` 并回退 `record-anything` 复制不删旧条目；加密审计队列的 KDF 域分隔串保留原值。老用户跨此版本升级 Mac 需通过 DMG/`install.sh` 并重新授予一次系统权限。（2026-12-01 用户确认，替代 2026-11-19 保留旧标识的决定）
- 新用户不靠命令行也能走完主链路：设置里一键把 Claude Code、Codex、Claude Desktop、Antigravity 接上 History（显示是否已接入，可断开）；没准备好时，时间线顶部（和确认提示同一位置）显示准备清单（2026-11-17 Claude 裁定位置）（系统权限、AI 模型能否连通、AI 工具是否接入），都完成后消失；可以导出密钥备份（Mac 在“设置 › 通用 › 自动备份”，Windows 在维护页）。（2026-11-10 确认）
- 国内下载副本（2026-12-10 用户确认，2026-12-10 Claude 定细节）：Mac、Windows 和 Android 安装包在 GitHub 之外另放一份到魔搭（ModelScope）。应用内对下载来源取样测速，按速度选择，不按语言或时区判断。Android 下载失败或 SHA-256 不符会自动换来源；Mac 使用 Sparkle 下载，失败后用户再点更新时换来源，测速尚未完成时使用 appcast 的地址。安装包签名、SHA-256 和 Sparkle EdDSA 校验沿用。官网下载页在对应按钮旁提供魔搭下载链接。发版脚本把同一个文件上传到魔搭，下载回来核对 SHA-256 后才把副本地址写进 `latest.json`，各端在魔搭保留最近三版。魔搭不可用时用 `--skip-mirror` 发版，只公布 GitHub 地址。

## 许可与贡献

- 许可证用 AGPL-3.0-only：任何人免费用、改、自部署；分发改过的版本或做成网络服务时须按同一许可证公开改动；对外说“开源”。眼下以用户增长为主，闭源商用另行单独授权，保留以后收费的可能。已发版本仍按发布时的许可证（FSL-1.1-MIT 或 MIT）。Android 包内的高通 QNN 运行库按 AGPL 第 7 条附加许可放行，写在 README 许可证一节。（2026-12-16 用户确认，替代 2026-12-14 的 FSL-1.1-MIT）接受外部代码前先加贡献协议（CLA），保住以后单独授权的权利。（2026-12-14 Claude 决定）
