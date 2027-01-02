---
paths:
  - "windows/**"
  - "hub/src/windows-*.ts"
  - "packages/platform/windows-env.ts"
---

# Windows 端

## 开发范围

- 2026-12-21 用户确认 Windows 继续开发。新增桌面共用功能或修复问题时，同时评估 Mac 和 Windows。此决定取代 2026-12-12 的暂停安排和 12 月 20 日仅开放双机互联的限制。
- 改共用行为先查对应的主题规则和 `schema/fixtures/`。只在一端实现时，写清另一端的差异和验证情况。先查明两端不一致的原因，确需保留的差异在 `scripts/windows-parity.json` 说明原因，补齐后删除对应条目。
- Mac 和 Windows 共用一个中枢、断网记录、恢复、授权和迁移按 [设备同步规则](devices-sync.md) 执行。共用样例见 `schema/fixtures/desktop-sync.json`。（2026-12-20 用户确认）

## 验证与发布

- 在开发机用 `bun run --cwd windows dev` 打开带虚构记录的 NSH 阅读窗口，入口与交互测试共用。正式构建从 `windows/App.tsx` 进入，使用 Rust 提供的数据和窗口事件。
- 日常按根目录 `AGENTS.md` 选测。全量验证时，根目录的 `bun run verify` 会跳过 `windows/`，需另跑 `bun run --cwd windows test`、`bun run --cwd windows build` 和 `bun scripts/windows-parity.ts --check`。前端构建包含类型检查。构建脚本优先使用版本匹配的 NSH CLI，首次需要下载时校验 SDK 的 SHA-256。
- Windows 原生部分在 Windows 上验证。先构建前端，再从仓库根目录运行 `cargo test --manifest-path windows/src-tauri/Cargo.toml --locked --lib`。在有交互桌面的 Windows 会话里，用 `bun run --cwd windows test --target windows --headless` 验证原生控件。用 `cargo test --manifest-path windows/src-tauri/Cargo.toml --locked --lib native_ui::smoke::native_windows_with_synthetic_data -- --ignored --exact` 验证实际内嵌界面、窗口与事件。两者都用虚构数据。分别报告前端检查、Windows 原生测试和真机验收结果。
- 改到 Windows 回听时，在有音频输出的交互桌面运行 `cargo test --manifest-path windows/src-tauri/Cargo.toml --locked --lib native_ui::output::tests::silent_stream -- --ignored --test-threads=1`。测试用程序生成的静音片段检查进度、暂停、继续、撤回和播完。
- Windows 独立发版，打包、签名和更新源核对见 [Windows 发版步骤](../zh/installation.md#windows-发版步骤)。

## 桌面体验与运行环境

- Windows 查看窗口以当前 Mac 客户端为设计基准。侧栏、设置、时间线及原文、搜索和项目页的内容层次与操作一致；改动后用同一组虚构记录在 Mac 和 Windows 真机对照。托盘行为、系统权限等已确认的平台差异沿用各端规则。（2026-11-30 用户确认）
- 2026-12-31 用户确认先把 Windows 全部界面迁到 NSH，范围包括主窗口、托盘面板和弹窗。保留 Windows 自己的 Rust 与 Tauri 2 外壳、系统接口、录音推理、随包 Bun 后台和插件。窗口关闭时释放对应的 NSH 视图，保留托盘和后台。2027-01-01 用户确认 Windows 适配原 Mac 设计，改 NSH 共享组件时一并核对 Mac，见 [多端共同规则](cross-platform.md)。Windows 上 Bun 须 ≥ 1.4.5（1.3.14 打开加密库会崩溃）。
- 后台在 Windows 上按本机模式运行（模式值沿用 `mac`，指“本机模式”，不改已发客户端读到的字段），由 Tacit.exe 托管起停，登录启动用当前用户的启动项，不装 Windows 服务。Windows 数据目录为 `%LOCALAPPDATA%\tacit-data`（2026-12-01 用户确认，与默认程序目录 `%LOCALAPPDATA%\Tacit` 分开）；首次启动在新数据目录尚不存在时自动迁移旧目录 `%LOCALAPPDATA%\record-anything`；根密钥用 DPAPI（当前用户）加密后放在数据目录，其余密钥照服务端存进 `secrets.enc`。
- 设备号为 `win-<8 位 base32>`。屏幕、浏览器、录音和微信来源分别用 `windows.screen`、`windows.browser`、`windows.audio` 和 `windows.wechat`。同机采集走本机接口（`/v1/ingest`、`run-plugin --hub`），连接其他电脑时走设备协议。

## 记录与识别

- 2026-12-21 用户确认跟进窄窗微信识别。气泡同时贴近收发两列时，用已有画面里的气泡底色判别发送方。浅色、深色和不同缩放的用例见 `narrow_bubbles_with_overlapping_columns_keep_the_correct_speaker`。

- 录音（2026-11-29 Claude 决定）：规则全部同 Mac（麦克风和系统声音两路、只留人声、间隔 60 秒分场、有“我”的声音才转写、会议软件正在用麦克风时例外、本机转写、后台不收音频、保留期同一设置）。麦克风默认“自动”：跟随系统默认输入，但默认输入是蓝牙耳机、电脑上又有别的麦克风时用别的（一开蓝牙麦克风耳机就切到通话模式、音质变差）；设置里可改成“跟随系统默认”或指定设备，选中的设备断开时回到“自动”。会议软件是否在用麦克风读系统的麦克风使用记录，名单同 Mac，按程序名认，浏览器不算。音频密钥用 DPAPI（当前用户）封在数据目录。转写进程是 Tacit.exe 的子命令，低优先级、按批启动、处理完就退出；有“我”的声音之后的对话记成 `windows.audio`，正文格式同 Mac，细则见 `docs/contracts.md` 5.7（2026-11-29 Claude 决定）。被判为回声的“我”的话（扬声器放出、麦克风录回来的）不算用户在场：去掉回声后这场里一句“我”都不剩，就按没有“我”处理，不写记录（2026-11-29 Claude 决定，起因是审查发现外放自己的旧录音就能让同场别人的话入库；Mac 已按同样的顺序判断）。
- 窗口截图（2026-12-21 用户确认）：Windows 本机后台按 `capture.md` 的规则保存和描述前台窗口。用 Windows 当前用户的 DPAPI 加密图片，绑定记录 ID。窗口检查不完整或无法识字时跳过。
- 屏幕正文（2026-11-29 Claude 决定）：`windows.screen` 在应用、标题、时长之外带窗口里看得到的文字，规则同 Mac（正文可搜索、不进整理、普通识字截图不落盘、写入前拦密钥）。先用 UI 自动化（UIA）读前台窗口，读不到或不足 80 个字时再截图交给系统自带识字（`Windows.Media.Ocr`）；UIA 读到的标 `ax`，用到识字的整段标 `ocr`、置信度 0.7。数据源总览“电脑上的活动”里屏幕下面是“截图识字”开关，**默认开**（和 Mac 默认关不同，Windows 上它不需要任何系统权限），关了只用 UIA，要先开屏幕。识字语言优先简体中文，没装中文识字包就用英文，开关详情里用一句话提示并给“打开语言设置”。Claude、ChatGPT / Codex、微信（`claude.exe`、`chatgpt.exe`、`codex.exe`、`weixin.exe`、`wechat.exe`）、黑名单、无痕窗口、锁屏、暂停、空闲满 2 分钟都不读；Tacit 自己的窗口也不读（里面就是记录本身）；窗口里有密码框时不截图。读取在独立线程，不拖前台：UIA 每 5 秒一次、文字不变加倍到 20 秒，识字 15 秒起到 2 分钟；读得慢的窗口（例如上千行的网页）下次至少隔 20 倍耗时，最长 60 秒，保证采集端占用 < 单核 3%。截图识字只在界面读取完整读完、确认窗口里没有密码框、且不是无痕窗口时才做；读取失败、超时、截断都不截图。只截目标窗口自己（不从整块屏幕拷，避免把盖在上面的别的窗口读进来），截不到就放弃这一帧。远程桌面和虚拟机窗口里的画面不识字，只记应用、标题、时长。先拦密钥再按长度切分记录（2026-11-29 Claude 决定，起因是审查发现密码框、无痕窗口、覆盖窗口和被切开的私钥都能漏过）。
- 微信对话（2026-11-29 Claude 决定）：`windows.wechat` 规则全部同 Mac（默认关、只读主窗口当前打开的聊天、读取频率和去重照 Mac、屏幕记录里微信只留应用标题时长）。识字前必须先用 UIA 找到输入框并把它以下涂掉，找不到就放弃这一帧，草稿永远不进识字。版面常量按平台分开，Windows 那组在微信 4.1.15、150% 缩放下实测；对方气泡和群聊昵称还是 Mac 的值。识字里的英文见下一条。真机测微信时不能用脚本往微信里打字、点按钮（2026-11-29 实测脚本发两条消息后三分钟被微信风控登出），测试消息由用户手动发，脚本只读。
- 屏幕识字里的英文（2026-11-29 Claude 决定，用户同意，起因是中文 Windows 只装中文识字包，读英文拆词、认错字，Mac 的 Vision 同时认中英不受影响）：Windows 自带识字负责找行和行框，含英文字母的行再交给开源识别模型 PP-OCRv6 small（Apache-2.0，约 20 MB）重读文字，纯中文行不重读（每帧几十行全重读会超出采集端 CPU 目标）。同一套 528 行虚构文字实测：英文出错率约 5.9% → 0.7%，中英混排约 7.1% → 1.6%。选型时比过 v5 mobile、v6 tiny、v6 medium：tiny 混排丢空格，medium 慢 4 倍、大 3.6 倍。模型不进安装包，照语音模型的办法下载（先 `models-v<N>` 自己的副本，再 ModelScope、Hugging Face，按 sha256 校验）；没下好时装了英文识字包就用它读英文行，都没有就只做拼词，不提示、不加开关。

## 查看窗口与托盘

- 查看窗口的两处取舍（2026-11-29 Claude 决定，Mac 暂未跟进）：准备清单里“AI 模型能否连通”在已保存配置通过连接测试、或成功整理过一轮时都算完成，改模型、地址或换 key 后失效；准备清单和待确认同时显示，不互相挡。项目页展开某件事的经过后，“最近的进展”里去掉经过里已显示的段（按段的日期和编号判断，不凭标题）。
- 托盘保留现有操作。左键点图标开关小面板，右键打开菜单。见[打开托盘小面板](../zh/windows.md#打开托盘小面板)。（2026-12-20 起随 Windows 客户端提供，取代 2026-11-29 的旧安排）
- 检查更新连不上时（2026-11-29 Claude 决定）：设置“通用”的版本行在配好更新源时一直显示“检查更新”，失败写“暂时连不上”，规则同 Mac。应用内更新后的自动重开不保留启动时的环境变量，只影响用临时数据目录做的测试，正式安装不受影响。

## 连接其他电脑

- 2026-12-21 用户确认对齐 Mac 离线搜索。只查了本机且没命中时说明范围，提示联网重试，不自动选中“问”。重试重新查原文和时间线。分页仍按时间和记录编号倒序，待发、撤回和私密记录沿用原规则。

- Windows 与 Mac / 远端后台互联（2026-11-30）：完整实现设备协议 v1（RFC 9180 HPKE Base/Auth）、直连与中转信箱选路、加密投影缓存（`viewer-cache.enc`）、`hub-binding.json` v1、5 步切换向导、可续传 `history.import.*` 导入、在线核对后切回、本地备份管理、中转信箱与设备管理（含手机二维码、电脑管理邀请）以及安全事件横幅。远端模式下本机后台停运，屏幕/微信采集上传、AI 会话/浏览器插件（`--transport stdio`）、录音同步与转写（`--transport stdio`）和查看窗口统一经远端加密会话收发，设备私钥与信箱令牌由当前用户 DPAPI 保护；AI 工具通过 `agent.enroll` 登记独立 `agent-*` 身份并跟随 `hub-binding.json` 直连远端后台。Mac 端与 Hub 同步识别 `platform: "windows"`、`win-*` 设备与 `windows.*` 来源。
