---
paths:
  - "hub/src/media/**"
  - "collector/Sources/**/Media*.swift"
  - "windows/src/media/**"
  - "android/app/src/main/java/top/jinso/tacit/media/**"
  - "ios/Tacit/Media*.swift"
  - "collector/Sources/Collector/AXReader.swift"
  - "collector/Sources/Collector/OCRReader.swift"
  - "collector/Sources/Collector/DataSource.swift"
  - "collector/Sources/Collector/SessionCapture.swift"
  - "packages/record/session-capture.ts"
  - "collector/Sources/Collector/WeChat*.swift"
  - "collector/Sources/Collector/CollectorUpload.swift"
  - "collector/Sources/Collector/CaptureStatePublishing.swift"
  - "collector/Sources/CollectorCore/DataSource*.swift"
  - "collector/Sources/CollectorCore/Segmenter.swift"
  - "collector/Sources/CollectorCore/Policy.swift"
  - "collector/Sources/CollectorCore/RecordRedaction.swift"
  - "collector/Sources/CollectorCore/WeChat*.swift"
  - "collector/Sources/CollectorCore/ChatName*.swift"
  - "collector/Sources/AudioStore/OutboxStore.swift"
  - "plugins/**"
  - "hub/src/plugin*.ts"
  - "hub/src/run-plugin.ts"
  - "hub/src/redact.ts"
  - "hub/src/chat*.ts"
  - "examples/**"
  - "windows/src-tauri/src/capture*.rs"
  - "windows/src-tauri/src/segmenter.rs"
  - "windows/src-tauri/src/policy.rs"
  - "windows/src-tauri/src/redaction.rs"
  - "windows/src-tauri/src/screen_text/**"
  - "windows/src-tauri/src/wechat/**"
  - "windows/src-tauri/src/outbox.rs"
  - "windows/src-tauri/src/plugins.rs"
  - "windows/src-tauri/src/plugin_io.rs"
  - "windows/src-tauri/src/extension_sources.rs"
  - "hub/src/screen-text-retention.ts"
  - "hub/src/source-health.ts"
  - "hub/src/capture-history.ts"
  - "hub/src/db.ts"
  - "collector/Sources/Collector/Viewer/ScreenExclusionSettings.swift"
  - "collector/Sources/Collector/ScreenExclusions.swift"
  - "collector/Sources/Collector/Viewer/SettingsSources.swift"
  - "collector/Sources/Collector/Viewer/ExtensionPlugins.swift"
  - "collector/Sources/Collector/Viewer/CaptureHistoryView.swift"
  - "hub/test/source-health.test.ts"
  - "collector/Sources/Collector/VisualFrames.swift"
  - "collector/Sources/Collector/Viewer/VisualSettings.swift"
  - "collector/Tests/CollectorTests/VisualFramesTests.swift"
  - "windows/src-tauri/src/visual/**"
  - "windows/src/settings/Visual*.tsx"
  - "hub/src/llm/codex-vision.ts"
  - "hub/test/visual-frame.test.ts"
  - "schema/fixtures/visual-*.json"
  - "hub/src/backup-originals.ts"
---

# 屏幕、微信、AI 会话与插件采集

- 图片、录音和视频可由用户主动导入。应用、MCP 和 CLI 共用主动导入来源，按明确关联挂到已有记录、谈话或项目里。操作者、内容来源和说话人分开，不把外部资料当作本人表达。沿用时间线、搜索和原文回看，单个文件失败不挡其他文件。主动选文件不恢复自动文件采集。（2026-12-31 用户确认）

- Mac 增加千问办公、豆包工作、TRAE、Cursor 和 VS Code Copilot Chat（2026-12-15 用户确认接入）。只读取本机可核实说话人和逐条时间的正文，不解密第三方聊天库，不把标题当成对话，不改第三方工具设置。编辑器仅凭前台时长不判断漏记，覆盖范围和实测证据见 `docs/ai-session-coverage.md`（2026-12-15 Codex 定细节）。
- Mac 的 AI 会话保留总开关，每个内置工具可单独开关，默认都开，不重置原有选择（2026-12-15 用户确认）。关闭某个工具时停止读取和重试，已存记录保留。重新开启后可续发关闭前的待发记录，跳过关闭期间的消息，手动重读也遵守该选择（2026-12-15 Codex 定细节，见 `plugins/agent-sessions/workbuddy.test.ts`、`hub/test/session-checkpoint.test.ts`）。

处理微信分享、群名或导入去重时查 `docs/rules/wechat-import.md`。

- Mac 应用和网站排除从启用时起只影响本机屏幕和浏览记录，保留已有记录。恢复采集后也不回补排除期间的访问。录音、微信、AI 会话等独立来源仍由各自的采集设置控制。（2026-12-12 用户确认）

- 已有专门来源的应用（Claude、Codex、微信），屏幕只记应用、标题、时长，不存正文。（2026-11-16 确认）
- Claude Code 分支里抄来的旧话不再存一份：分支明确指回原消息，编号、说话人和正文都一致，且原文已被中枢确认接收，或与副本同在这一轮的待发队列里（加密落盘，送到为止）。分支上再开的分支逐层追回最早那份。时间不参与比对，因为开分支时最后一句会被改成开分支的时刻。分支新话、独立同文、找不到来源、原会话不采集和原文被拒收后才出现的副本照常采集。已入库的副本不追溯删除。回归见 `plugins/agent-sessions/main.test.ts` 和 `hub/test/session-checkpoint.test.ts`。（2026-12-16 用户确认，2026-12-18 用户同意放宽“等原文确认”，起因是分支的分支、刚说完就开的分支和改过时间的末句仍存了两三遍）
- Claude Code 和 Codex 明确标记最终回复时，下次扫描就收录到这条回复，后续新问题留到下一批。没有结束标记时沿用下条等待规则。排除 Codex 标记的子任务和自动审批会话，升级时也不再上传这类会话里尚未发出的内容。已入库的原文保留。用户的普通对话即使讨论审批也照常记录。（2026-12-13 用户授权 Codex 按实测决定，回归见 `plugins/agent-sessions/main.test.ts`）
- 未收到最终回复标记的 AI 会话（Claude Code、Codex）在会话安静满 3 分钟，或一批里最早的内容已等满 15 分钟时就上传，不再等整点那一小时结束，最晚约 20 分钟进时间线草稿。只有 AI 回复、没有用户输入的后续批次算上一条输入那一轮的延续，在每条输入最多 30 分钟之内接着计在场时间；自动续跑仍计 0。（2026-11-21 Claude 决定，用户同意）
- Claude Code 和 Codex 的主会话照常保存用户输入和最终回复。以后不再记明确标记的过程话（Codex 的 `phase: "commentary"`，Claude Code 的 `message.stop_reason: "tool_use"`），被打断而没给出最终回复时也不补记。Claude Code 的 `isSidechain: true` 行和 Codex 首行 `thread_source: "subagent"` 的整个会话都跳过，包括子任务内部标为用户输入的内容。没有这些标记的日志沿用原有规则。跳过的行照常推进读取进度，无需报格式变化。规则从下次读取的新内容开始生效，已入库的记录保留，已有文件无需重扫。（2026-12-06 用户确认）
- AI 会话等待上传期间的正文不以明文落盘（2026-12-06 Claude 决定，对齐“采集端明文缓冲”一条）：读取进度和待发批次先按现有规则拦密钥，再用单独的钥匙（`session-checkpoint-key`，和其他钥匙放在同一处）加密后写盘；旧的明文进度在加密副本写稳后才替换。另存不含正文的确认哈希和批次断点，重连后从断点续发，回执丢失时沿用原来的编号和正文。后台拒收的原记录加密保留，每轮开头再发一次，收下或判重后移除，其余记录和采集继续。拒收留存最多 32 MiB、两万条，超量先丢最旧的，留存满 30 天也丢弃，按类别每轮最多记一次日志；源文件还在时可重新导入。存钥匙的地方暂时读不了，或确认库暂时无法访问时，保留文件、下次再试。钥匙确定没了、密文解不开或确认库损坏时，记一次重置，保留还能读的进度并补读缺失部分，进度全丢时默认回看最近 7 天。损坏的确认库改名留到下一次成功运行。补读时按已确认的哈希跳过消息，独立编号只用在重置回看的小时，其余历史沿用原编号，判重和删除墓碑照常生效。恢复完成或回看窗口过期后，确认哈希照常裁剪，但落在回看窗口里的保留下来（之后“导入全部历史”靠它们跳过已发过和已删掉的内容），回看窗口最多保留 16 段。只有确认库损坏、读取进度完好时不开回看窗口，历史沿用原编号。重置时先把回看窗口写进确认库、再写读取进度，中途被打断也不会让窗口里的哈希被裁掉。升级到带确认哈希的版本之前发出的内容、确认库和读取进度一起丢失、回看窗口被挤出 16 段、已有回看窗口之后确认库又损坏时，手动重导仍可能出现重复。（后两句 2026-12-06 Claude 决定，起因是第三轮审查实测重置前一周的记录在 8 天后重导时重复入库、删掉的回来）降级前先让当前版本把待发和拒收留存发完。
- 内置 AI 会话的删除标记随历史库保留。进度和回执都丢失、恢复时批次改变，仍按来源和会话核对单条消息指纹、消息时间和可核实的替代标识，跳过已删除或仍在库中的消息。旧记录没有逐条时间时保护原区间，只有旧删除标记时保护同一会话同小时内截至删除时的历史。无法分辨时跳过重叠批次。回归见 `hub/test/session-deletion.test.ts`、`hub/test/session-provider-replay.test.ts` 和 `hub/test/session-checkpoint.test.ts`。
- 浏览器同一站点连续访问合并成一条，只对新记录生效。（2026-11-16 确认）
- 读浏览器历史时尽量不留整库明文副本（2026-12-06 Claude 决定）：Mac 上先原地只读。库忙或打不开时，改用不抢锁的只读，读前读后核对文件没变。两种都读不到（一直在写、或独占加预写日志）才复制到只有本人能读的临时目录。读完立刻删，下次启动清掉被强杀留下的副本。超过 1 小时的副本即使原进程号还在使用也清掉。任何情况下采到的记录不比复制方式少，也不往浏览器的文件里写任何东西。浏览器换了历史库（重装、恢复、清库）时自动认出来，补读最近 7 天，已经删掉的记录不会因此回来。文件身份相同、至少一条锚点访问仍在库中且留存锚点全部吻合时，删掉末尾访问也会保留同库的读取进度。若浏览器把删掉的 ID 分给新访问，新访问用内容指纹编号，避开旧编号。手动导入同一个库时，回执过期的旧访问仍可读到，并沿用原来的记录编号。“已读回执”只留最近 7 天加 5 分钟、每个浏览器配置最多 8,192 条，不含网址和标题原文。保存进度时也裁剪已经移除的配置。已知限制：有配置持续读取失败时，宿主会保留上一次成功的进度，磁盘上的过期回执要等整轮成功才裁剪。Windows 即使普通只读也可能在源库旁新建日志文件。没有非空 WAL 或回滚日志时用免锁只读，读前读后核对文件身份、大小和时间。读到一半文件变动就丢弃这次结果再试。仍不稳定或有未合并日志时用临时副本，读后删除。（2026-12-21 用户确认优化，Windows 真机用虚构历史库验证）已知限制：浏览器里删过片段开头的访问，且超过 7 天后手动重新导入时，这段浏览可能以新编号再出现一次。
- 屏幕切到别的窗口不足 15 秒又切回来，算原窗口同一段，不拆成两条；只对新记录生效。（2026-11-18 Claude 决定）
- History 记录的粒度是活动片段，不是每次界面变化。记录写入后不再修改。（原文未注明日期）
- 用户可以手动补写 History。手机上的补写、修正和桌面快捷入口 2026-11-22 撤下：配对以来一条都没用过。（原文未注明日期，2026-11-22 Claude 调整）
- 采集端负责所有读取并持有系统权限；中枢只接收数据，不申请系统权限。（原文未注明日期）
- 数据源（屏幕、OCR、录音、微信和各插件）按同一接口注册，可插拔；每个数据源有单独开关，停用后不读取、不申请它的权限。设置页统一显示权限状态、授权、上次运行和立即运行。（2026-11-09 确认）
- 微信做两条路线：读微信窗口（辅助功能 / OCR）解析出对话，以及导入微信导出的聊天文件。不解密本地聊天库。（2026-11-10 确认）读窗口做成"微信对话"数据源，默认关闭，开启后按会话拆成消息；开着时通用 OCR 不再读微信，没开时通用 OCR 也去掉左侧会话列表。识字把聊天名读错一两个字时，以“同一条消息出现在两个相近名字下”为准合成一个聊天，只读主窗口，单字标题要在会话列表里对得上才算（2026-11-26 用户确认，起因是一个聊天 14 天里被读成 4 种名字、同一条消息存了几遍，图片查看器里的图标被认成“品”“凹”这类聊天名）。
- 读微信窗口时，消息日期不能确定就等下一次能看到完整时间再记。Mac 群名优先用当前选中会话行与聊天标题核对，避免把识字错别字当成群名。（2026-12-01 用户确认）
- Mac 在 30 秒内反复读到同一聊天、同一发言人（含自己）、同一时间分隔下略有错字的长消息时，只把截图识字的重复读数合为一条；同屏另一个气泡，或数字不同的消息继续记下；只差标点、正负号、货币符号或问号感叹号的仍按同一条算，指纹不含这些符号，因为识字常读丢它们，换指纹还会让升级后重读的旧消息再存一份、删过的消息绕过删除记号（2026-12-11 Claude 决定，见 `weChatLongOCRVariantsAreRecordedOnlyOnce`、`weChatLongOCRPunctuationNoiseStaysOneMessage`）。
- 微信漏读（2026-12-04 用户确认修，Claude 定做法）：时间分隔滚出屏幕后，能和同一聊天之前读到的内容接上就沿用那条分隔，接不上仍等下一次。Mac 直接读微信提供给读屏软件的文字，微信不在最前面时也记正打开的聊天；没点开的聊天不记，输入框草稿从不读，读不到时退回截图识字。分不清是谁说的先不记，等看得见时再补。
- Mac 和 Windows 的「微信对话」由官方随应用提供，用户主动添加后才开始采集。已经开启的人升级后继续记录，保留原来源和历史。添加后可以暂时关闭，再从列表开启。窗口读取和隐私过滤由采集端把关，微信的群名、气泡和消息时间由各端的原生适配处理。（2026-12-01 用户确认）
- Mac 暂时收起本地插件的安装入口，保留协议、权限隔离、定时采集和开发样例。已安装的插件仍可配置、启停、更新和卸载，历史记录不变。原因是当前样例都依赖用户准备单个文件，未体现一次接入后持续自动记录的价值。（2026-12-14 用户确认，替代 2026-12-01 开放本地安装入口的决定）
- Windows 的本地文件插件与 Mac 共用清单、安装确认、启停和读取进度。插件单独按 Windows 实际运行环境验证，只有用户启用的插件才计入来源数。（2026-12-02 用户确认）
- 第三方插件安装前按清单生成配置表单，展示权限和拟读取的路径。用户确认后安装，默认停用。插件只读代码快照、自己的游标和用户选定的文件或目录，不联网、不写文件、不启动子进程，隔离不可用时拒绝运行。所有插件记录统一过黑名单、密钥拦截与格式校验，内置来源沿用现有能力。卸载时可保留记录或走真删流程。既有 Git 来源记录并展示固定提交与内容快照，更新需重新确认预览。转写、说话人识别、OCR 等处理器也可替换引擎。（2026-11-10、2026-11-13 确认）
- Mac 待发送记录磁盘上限 1 GiB，超出时丢最旧的，丢弃数显示在状态页；宁可丢最旧的待发送记录也不写满磁盘。状态页的转写队列取本机采集端的状态，标为“本机”。（2026-11-19 Claude 决定）
- AI 会话来源不写死（2026-12-12 用户提出“不该限定死只有 Claude Code 和 Codex”，Claude 定做法）：T3 Code 本机库里 Claude、Codex 以外提供方（Antigravity、MiniMax 等）的对话记成 `t3_code.session`，Claude 和 Codex 的照旧由原生读取器读，避免重复；主会话派出的子任务线程跳过，里面的“用户输入”是 Agent 写的任务说明。新版 Antigravity CLI 的 `conversations/<id>.db` 也读。第三方插件输出的记录在 `context.extra.ai_session` 写 1，就按 AI 会话进时间线、概述、项目归属和 AI 查询，不用等 Tacit 发版，写法见 `docs/plugins.md`。
- 屏幕正文只保留 2 天（2026-12-12 Claude 决定，用户同意）：`mac.screen`、`windows.screen` 结束满 48 小时后由后台清掉正文和全文索引，只留应用、标题、网址、时长和读取方式；这是“记录写入后不再修改”的例外，和录音过期一样不留墓碑。2 天内照常可搜索。已经进了加密备份的旧正文随备份过期。
- 多模态回看（2026-12-21 用户确认，Mac 和 Windows 本机后台）。Mac 和 Windows 新安装时，窗口截图默认随屏幕记录在本机加密保存，独立于普通截图识字。老用户保留原选择，未选择的首次保存前先征求同意。在线描述默认关闭，首次启用需单独确认。仅描述通用界面布局的文字不保留，不影响窗口截图的保存。已保存的截图默认保留 30 天，可单独设置保留天数或选择不自动清除，方便回看模型遗漏的细节。图片到期只清除图片，过滤后的视觉描述长期保留，不随屏幕正文在 48 小时后清除。删除原始记录时仍须连带删除对应截图和视觉描述。保存截图与向在线模型发送截图分别授权，配置文字整理模型不代表同意发送图片。
- 来源健康（2026-12-12 用户确认分设备修复，Codex 定细节）。同一台 Mac 最近 24 小时内，某个 AI 工具前台使用期间没记到会话的时长累计满 30 分钟，或微信从以直接读取为主退回到全靠截图识字，在设置的数据源行提醒。只看元数据，给短时切窗和采集留 5 分钟余量。共用宿主和不采集的聊天模式见 `hub/test/source-health.test.ts`。停用或暂停时不提醒，不弹窗。
- 微信 4.2.1 会在运行途中停止提供界面文字（2026-12-10 13:57 起实测：窗口还在，内容区对读屏请求一律回“未实现”，只剩窗口和三个按钮共 6 个元素；Tacit 和微信都没重启；从 Tacit 一侧打开 `AXEnhancedUserInterface`、`AXManualAccessibility` 或注册观察者都不能恢复）。这时退回截图识字；截图识字跳过图片里的字，聊天名要和选中会话对得上（2026-12-12）。重开微信能否恢复待用户验证。

- 核心与来源无关（2026-12-12 用户提出，Claude 定细节）：任何来源进来，去重、拦密钥后写成当天总结和能点回的原文，交给用户和 AI 工具；微信、录音、各家 AI 会话都只是来源，能按插件增加。来源坏了（在用却记不到）要自己提示出来，不靠人工体检，见 `docs/rules/capture.md`“来源健康”。
- 屏幕和微信读到的私钥（2026-11-29 Claude 决定，起因是 Mac 跟进修复三轮审查都发现滚动读取时私钥正文漏遮或误删普通文字）：每读一次（一次辅助功能 / UIA 读取或一次截图识字，含输入框草稿、微信整帧、诊断预览）先单独处理，再去重并进段落。这次读到的内容里只要出现私钥开头行或结尾行（`-----BEGIN/END … PRIVATE KEY-----`），就把边界标记和所有只由 `A-Za-z0-9+/=` 组成、至少 16 个字符的行或词换成 `[已脱敏:私钥]`，相邻的合成一个；同一行里的其他文字保留。不回头删除之前读到的内容。段落结束时整段再做一次普通脱敏，然后才切分。一次读取里只读到私钥中段、既没开头也没结尾的，不遮，算已知限制。计数只作参考，按最终正文里的标记数。

## 来源排序与屏幕正文

- 来源按离用户意图的远近定角色：用户说的写的最高，别人对用户说的其次，用户看过的最低。AI 会话、微信等聊天、录音是主体；屏幕和浏览器只当时间骨架（应用、标题、时长），正文可搜索、不进整理。（2026-11-16 确认）屏幕正文只保留 2 天，之后只留应用、标题、网址和时长（2026-12-12 Claude 决定，用户同意；参考 Computer History 原始事件只留 48 小时，起因是屏幕正文多是侧边栏、信息流这类反复出现的界面文字，又是误记密钥的主要来源）。

## 普通识字与关键截图

- 普通截图识字只在内存里处理图片（2026-11-13 确认）。Mac 和 Windows 新安装默认加密保存关键截图，升级授权及视觉描述的保留规则见 `docs/rules/capture.md`（2026-12-21 用户确认，Mac 和 Windows 本机后台）。

## 停止采集的来源

- Git、终端命令、文件、剪贴板四个来源 2026-11-16 冻结，2026-11-22 连同日历来源删掉代码（用户确认）：冻结后没有新记录，日历 7 天只记 1 条、只用来做“日历有会也转写”的例外。已有记录保留、可搜索，不进时间线；升级时清掉它们在采集端的开关和文件夹设置。
