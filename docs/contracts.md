# 接口契约（v1）

这三份契约是各模块并行开发的共同边界，改动要先在这里改，再改实现。

## 1. 记录格式

- 唯一来源：`schema/record.schema.json`。TS 类型和校验在 `packages/record/index.ts`（`RecordV1`、`validateRecord`）。
- `id` 是生产方生成的 ULID（`ulid()`）。
- `source_ref`：来源内部的稳定键。凡是会重复读取外部存储的来源（会话日志、浏览器历史、git、shell 日志），**必须**填，hub 以 `(source, source_ref)` 唯一，重复发送是空操作。
- 时间一律 RFC 3339 带时区；采集活动使用 `toLocalIso()` / `LocalTime.iso()`，服务端接收、审计和墓碑使用 UTC `Z`。`kind=span` 必须有 `t_end`。允许同一时刻使用不同偏移表示；排序、范围和间隔必须使用 `Date.parse` / `t_start_ms`，不得按带偏移的时间字符串比较。日记和使用天按中枢当地自然日；已有不可变记录不为统一格式改写。
- 当前 TS 类型及 Swift 的生产方子集为手写，不声称已经生成。`schema/fixtures/mac-record.json` 同时由 Schema 校验与 Swift 编解码往返测试约束；Swift 未声明的字段（例如媒体和修正）由对应生产方另行产出。
- `title` 一行，能用规则拼就不调模型；`body` 是详细正文。
- 记录写入后不可修改。修正是一条 `source: "manual.correction"`、`corrects` 指向原记录的新记录。
- 逐句修正沿用 `manual.correction`。`corrects` 始终指录音转写的根，`body` 是替换后的完整正文。在 `context.extra.conversation_line_correction` 写入 `{ expected_revision_id, line_index, original_text }`。版本 ID 是读到的有效版本，行号按 LF 从 0 起，空行计数。`original_text` 是这行前缀之后的原始正文，包含旧正文的尾部空白。时间、说话人、前缀的空格、行尾和其他行原样保留。无前缀的旧行也保留原格式。新文字去首尾空白后须有改动，最多 1,000 个 Unicode 码点，不能含换行、Unicode 行分隔符或控制字符。沿用写入前脱敏。共用样例见 `schema/fixtures/conversation-line-correction.json`。
- 逐句改说话人同样是一条 `manual.correction`，元数据放在另一个键 `context.extra.conversation_speaker_correction`：`{ expected_revision_id, line_index, original_text, original_speaker }`。前三项与逐句修正相同，`original_speaker` 是这行冒号前的原说话人标记（`我`、`对方` 或 `对方 N`，按原样）。`body` 只把这行的说话人标记换成新标记，时间、前导空白、冒号、冒号后的空格、正文、行尾和其他行原样保留。新标记只能是规范写法 `我`、`对方` 或 `对方 N`（N 为无前导零的十进制数，中间一个半角空格），按规范写法比较须与原标记不同；没有这三种标记的行不能改。一条修正只能带两个键中的一个，两个都带返回 400。说话人修正不进认声：声纹、本人认定、聚类、阈值、本人在场计时和转写决定只读录音根和声音数据，不读修正版本。共用样例见 `schema/fixtures/conversation-speaker-correction.json`。
- 生产方不做模型调用。密钥拦截以 hub 为准（hub 写库前一定再过一遍）；生产方能先拦更好，拦了就把数量写进 `redactions`。

`source` 命名（v1）：

| source | 生产方 |
|---|---|
| `mac.screen` | Mac 采集端（AX / OCR） |
| `mac.app` | 保留，v1 不用：应用使用记录并入 `mac.screen` 时段（读不到正文时也照样记应用、窗口标题和时长） |
| `windows.screen` | Windows 采集端：形状同 `mac.screen`（浏览器窗口带 `context.url`），正文来自 UIA（`capture.method = "ax"`）或截图识字（`"ocr"`、置信度 0.7）；Claude、ChatGPT / Codex、微信只留应用、标题、时长，不带正文 |
| `mac.clipboard`、`mac.file`、`mac.calendar`、`mac.shell`、`mac.git` | 已撤下（2026-11-22），只剩旧记录 |
| `mac.wechat` | Mac 采集端"微信对话"数据源（默认关闭）：读微信窗口聊天区，一条消息一条记录，格式见下 |
| `mac.browser` | plugins/browser |
| `claude_code.session`、`codex.session` | plugins/agent-sessions |
| `antigravity.session`、`opencode.session`、`codebuddy.session`、`workbuddy.session`、`copilot_cli.session`、`droid.session`、`qwen_code.session`、`gemini_cli.session` | plugins/agent-sessions |
| `manual.note`、`manual.correction` | 网页手动补写 / 修正 |
| `manual.agent` | 用户让 Agent 代存的内容（MCP `history_append`，见 4.6）；`context.app` 是写入的 Agent，内容变化时的修正仍用 `manual.correction` |
| `manual.media` | 主动导入的外部资料，见 4.6。只有本机导入服务及受校验的文字恢复能建立记录，普通 ingest 拒收。每份原件独立成记录，同组在时间线上合看。 |

AI 会话来源以 `packages/record/agent-tools.ts` 为准。每个工具使用自己的来源名，并按上面的 `source_ref` 规则去重。Cursor 暂无会话来源。变更目录后运行 `bun packages/record/generate-agent-tools.ts` 更新 Swift 和 Android 的目录与资源。

### 1.1 微信消息记录

Mac 的微信读窗口来源使用 `mac.wechat`。文字取自微信提供给读屏软件的界面（`capture.method = "ax"`），读不到时截图识字（`"ocr"`，置信度 0.7）。中枢按 `context.chat` 归组。导入其他应用的聊天记录时使用下一节的通用约定。

- `kind = "event"`；`t_start` 是消息时间。读窗口只能看到界面上的时间分隔（"15:33""昨天 15:33""11/03 09:57"），分隔滚出屏幕后，能和同一聊天之前读到的内容接上（连着对得上的文字合起来不少于 5 个字，只对上一条时不少于 7 个字）就沿用那条分隔。Mac 直接读到文字时，同一条消息按它在微信列表里的位置认；整屏没有分隔也接不上时，用会话列表里这个聊天的时间，只用来记 Tacit 启动 5 分钟以后的消息。无法确定日期和时刻、接不上，或与下方消息的时间顺序冲突时暂不采集；再次看到分隔后再记。Mac 和 Windows 的共用样例在 `schema/fixtures/wechat-times.json`。
- `context.app = "com.tencent.xinWeChat"`，`context.chat` = 会话名（群名去掉"（人数）"）。
- 读窗口时会话名去掉首尾空白、中文之间及中文与字母数字之间的空白，英文词间保留单个空格；纯符号、导航箭头开头的标题及以常见文件扩展名结尾的预览窗口不产出消息，不回退取别的标题；单字名（如「茶」）只在左侧会话列表里也有同名一行时才算聊天，否则多半是图标被认成了字。只读主窗口（标题为 Weixin / WeChat / 微信），没有主窗口时读其他窗口，图片查看器和文件预览窗口不读。同一条消息（是否本人发、规整后的内容、上方时间分隔都相同）出现在只差一个字（6 字以上差两个字）的两个聊天名下时视为同一聊天：采集端在本次运行内统一成读到次数最多的写法、按聊天编号本地去重；中枢按全部微信记录用同一规则合并旧写法，用于分段、片段分组、项目忽略、展示和搜索（搜索词落在某个聊天名里时同时找其他写法里对应的字），同一聊天里内容和时间分隔都相同的重复消息在时间线里只算一条、其余挂在它下面。旧记录不改写，聊天名比较键去掉所有空白，Mac 上对得上当前选中行的完整群名优先于只从标题读到的写法，同级再按记录数取舍。Mac 直接读到的会话名（`capture.method = "ax"`）是准的：两个都直接读到过的名字不合并，合并识字读错的写法时用它。
- `context.extra`：`sender`（昵称；自己发的是"我"）、`from_me`（0/1）、`group`（0/1）、`shown_time`（读窗口时界面上的时间分隔）。Mac 用选中会话行核对过本条群名时附 `chat_name_source = "selected_row"`。
- `title = "微信 · 会话名 · 发送人"`，`body` = 消息文字；图片、语音只有占位时不记。
- `source_ref`：读窗口用 `fp:` + sha256(会话、发送人或"我"、内容、时间分隔) 前 12 字节的十六进制。时间分隔换算成 `yyyy-MM-dd HH:mm`，来回切换会话、上下滚动、隔天重读看到的同一条消息是同一个 `source_ref`，中枢去重。2026-12-04 以前的版本按界面原文计算，升级后重读旧消息会多存一份。
- Mac 读当前打开的聊天，微信不在最前面时也读（2026-12-04）。会话列表只取当前聊天那一行，其他聊天和输入框从不读取。界面文字不含发送人，有分不清的消息时截一次消息列表，按头像在左还是右判断；微信被挡住或在别的桌面时截图会停在旧画面，和文字对不上就先不记，等看得见时再补。
- "微信对话"开着时，屏幕记录（`mac.screen`）只留微信的使用时段，不带微信窗口的文字；任何时候都不读微信输入框（草稿）。
- 读窗口和导入插件的同一条消息暂不跨来源去重（时间精度不同），后续按会话、发送人、内容、时间就近匹配。
- Windows（2026-11-29）：读窗口的来源是 `windows.wechat`，形状和上面完全相同，`context.app` 也写 `com.tencent.xinWeChat`（不写程序名），这样两台电脑读到的同一个聊天在中枢是一个聊天；全部由截图识字得来，微信被别的应用挡住时也读（2026-12-18），最小化、关到托盘或在别的虚拟桌面时不读；中枢的聊天名合并、时间线分段和重复消息折叠对两个来源一视同仁。

#### 微信导入去重

`/v1/ingest` 和配对设备上传共用同一套判重。只比较两种情况：转发导入（`context.extra.import = "forward"`，手机和电脑都有）对读窗口得来的微信记录，以及不同来源的两份转发导入。两份读窗口的记录之间不比，同一来源的两份转发导入之间也不比（重导靠 `source_ref` 挡住），所以同一份导出里两句相同的短回复都会留下。以下条件同时满足时，只保留先入库的记录，后来的一条按 `duplicates` 确认送达。

一批记录先过完入库的全部检查，被拒收的不参与比较；通过的微信记录按（转发还是读窗口、来源、聊天、是否私密）分组，每组和已入库的另一路记录按时间先后做对齐（`hub/src/wechat-match.ts`）；同一批里先处理的组也算已入库。转发组先对其他来源的转发，再对读窗口；读窗口组只对转发。已经配上的消息留在原位、不再参与配对，也不当作相邻：第一轮配上的、再次发来的已记副本、库里已被这一路别的副本抵掉的那条都这样处理。私密记录只和私密记录比。组内消息按相邻间隔超过 60 分钟切段，每段最多 500 条、首尾不超过 3 小时（跨过这个边界时，本可由另一段佐证的读错字那句会多留一份），各段只和自己前后 60 分钟内的记录对齐。

- 两边按各自的微信应用标识归并聊天名别名，再去掉所有空白，结果相同。消息开始时间相差不超过 60 分钟。两边的 `from_me` 都已知且一致；库里 `from_me` 未知或没有聊天名的记录不参与比较。发送人名字去掉所有空白后为空，按没有名字算。
- 正文按入库时的脱敏规则处理，再去掉 Unicode 字母和数字以外的字符（`/[^\p{L}\p{N}]/gu`），得到比较键，空键不比。另取标记串，两边必须相同：按 NFKC 规整、去掉空白后的数字串（带货币符号 `$¥€£`、正负号、小数点、冒号、百分号，以及数字之间的 `+ - * / × ÷`），再加上正文里有没有问号、有没有感叹号。所以“+5000”和“-5000”、“10.00”和“1000”、“$100”和“¥100”、“3/4”和“3*4”、“明天去？”和“明天去！”都不是同一句。表情不比，读窗口可能显示得和导出不同。两键相同为“同文”。至少一边是截图识字（`capture.method = "ocr"`）时，两键都至少 6 个字、至多 400 个字、长度差不超过 2、编辑距离不超过 max(1, ⌊较长者字数 / 8⌋) 为“近文”；导出、辅助功能读取和另一台设备的导出都是原文，不算近文。
- 对齐保持两边各自的先后顺序，每条最多配一条，取总分最高的配法（能单独认定、其余同文、近文依次降分，同一发言人优先）。能单独认定：同文，且两边都是本人、或发送人名字去掉所有空白后相同、或键至少 10 个字。
- 配出来的每一对还要站得住。两对“紧挨”指它们在两边都是相邻的两条，两边各自的开始时间相差都不超过 60 分钟；一串互相紧挨的配对叫一段连续配对，只有一边有的消息会把它断开。
  - 名字不同的一对（两边都有名字且不同）：这两个名字有一个原样出现在对方那边、或某人对应了不止一个名字时，这一对作废，也断开连续配对。近文还要求同样两个名字另有一对同文。
  - 能独立成立的一对：同文，且两边都是本人或发送人相同；或名字不同但同样两个名字至少配上两对同文；或名字不同、至少 10 个字，前一对或后一对在任一边相邻、时间相差不超过 60 分钟，且那一对是同文、名字没有作废、两边都有名字。
  - 其余同文（名字不同的短句，或别人发的消息有一边没有名字）：前后都有紧挨的配对，并且它所在的连续配对里有能独立成立的一对。
  - 近文：它所在的连续配对里，前面和后面都有能独立成立的一对。更正总在原句之后发，所以在一边读到范围的头尾、差一个字的那句分不清是读错还是改了说法，两句都留。
  - 按留下的相邻配对在任一边相隔超过 60 分钟切开，每一段里既没有能单独认定的一对、同文对数又不到 3 或按 min(键字数, 10) 累计不到 12 时，这段都不算重复（单聊常全是短句，名字两边又不同）。
  - 手机问群名时只用来猜聊天名和“哪位是你”，用户还要确认：名字没有作废的配对都算，不要求独立成立或紧挨。
- 配上的新记录按 `duplicates` 确认送达，不入库，同时在 `wechat_copies(source, source_ref, record_id, forward)` 记下它是哪条已存记录的副本（不含正文；没有 `source_ref` 的记录用 NUL 加 `id:` 加记录 ID，不会和设备写的 `source_ref` 撞上）。同一条再发来（读窗口重启后重发）仍按重复确认，被它配上的那条删掉之后也一样。一条已存记录对每一路（来源加转发或读窗口）最多抵一次，所以之后同一路读到的同句新回复照收。

转发聊天名归并（2026-12-11）：导出文件不写聊天名，转发导入存下时的 `context.chat` 只是猜测。转发组判重之前，中枢把每段转发前后 60 分钟内的非私密读窗口微信记录（含同一批里全部读窗口记录）按归并别名后的聊天分组，逐组和这段转发做上面的对齐；私密转发不参与。各段里覆盖率（对上的读窗口消息占它们首尾之间该聊天读窗口消息的比例）至少一半的对数按聊天累加，合计至少 3 对的聊天里，对上对数最多且不和第二名并列的胜出，写入 `wechat_chat_links(app, chat, target)`：`app` 为归并用的微信应用标识，`chat` 为去掉空白后的转发聊天名，`target` 为胜出聊天归并后的显示名。聊天名别名随即把两者归成一组，显示名优先用读窗口出现过的写法，这组转发再按归并后的聊天判重。读窗口组判重之前，对前后 60 分钟内已入库的转发按同样条件补认，这一组本身也算读窗口记录。读窗口出现过的名字（含同一次上传里任何位置的读窗口记录，即使排在别的记录后面或没通过检查）、已归并过的名字不再归并。归并目标总按读窗口聊天处理，显示名用它；转发存的名字留作搜索别名。打开数据库时对已有转发补认一次，并把已有归并涉及的整理片段补改一次，做过的记在 `wechat_chat_link_runs`（`forwarded-chat-links`）。归并后，含这些转发的整理片段按归并后的聊天重算片段键，涉及的日期标记重新整理；已润色片段的检查点记着所属活动（哈希），改名后这段重新润色；没有检查点的旧版当天回顾含这些转发时整份清掉重写，和删除原文时一样。当天草稿和时间线把聊天按所属应用（`chatApp`，手机微信算作电脑微信）加归并后的聊天名分段，不按来源，所以手机转发和电脑读窗口的同一聊天在同一段。归并只改聊天名分组，不改、不删记录。

撤销转发聊天名归并（2026-12-11 Claude 决定）。本机管理接口 `GET /v1/records/:id/wechat-chat-link` 返回 `{ link: { chat, target } | null }`，其中 `chat` 是这条已入库转发记录原来存下的名字。当前有归并才返回两个名字。确认后 `POST` 同一路径，发送 `{ target }`，成功返回 `{ undone: true }`。配对设备直连使用 `wechat.chat-link.get { id }` 和 `wechat.chat-link.undo { id, target }`，限管理级，查看级及信箱请求返回 403。后台在同一事务核对记录和目标，目标已换时返回 409，同一次撤销重试仍成功。

撤销在 `wechat_chat_link_rejects(app, chat, target, created_at)` 按应用和两个去空白后的名字记录否决，删除 `wechat_chat_links` 对应行并更新 `chat_alias_state`。上传和开库补认跳过被否决的目标，其他目标继续按原条件匹配。原记录保留。后台按撤销后的聊天重算受影响片段的键，已混在同一片段的记录重新分开，涉及的日期重新整理。

整理用聊天别名保留两类记录提供的截图识字证据。一组有公开记录时，显示名只能选公开记录里出现过的写法。全是私密记录的组沿用原有显示名规则。整理读取旧片段时也用当前别名核对显示名。

同来源同 `source_ref` 的记录和删除墓碑继续挡住同一批重导。墓碑没有正文，无法跨来源比较：删掉一条导入消息后，之前没被判成它副本的读窗口消息再读到时会记下，已经在 `wechat_copies` 里记为副本的仍按重复确认。

### 1.2 通用聊天导入约定（第三方插件）

从聊天导出文件导入消息的第三方插件（`source = "plugin.ext_…"`，`capture.method = "file"`）沿用以下最小字段，即可进入时间线分段、当日整理、决策依据与搜索：

- `kind = "event"`，`t_start` 为带时区的 RFC 3339 消息时间；`source_ref` 为每条消息的稳定键，保证重复导入不产生重复记录。
- `context.chat` = 非空会话名（字符串）；`context.app` 可选（填来源应用或平台标识）。
- `context.extra.from_me` = 整数 `1`（自己发出）或 `0`（对方发出）；中枢按 `context.chat` 与 `from_me IN (0, 1)` 识别聊天主体证据并区分本人发言权重。
- `context.extra.sender` = 发送人称呼；可选 `context.extra.group` = `0` / `1`。
- `title` = 一行标题（如 `会话名 · 发送人`，不超过 200 字）；`body` = 该条消息原话正文。普通消息的 `sensitivity` 填 `normal`，私密消息填 `private`，沿用记录的隐私规则。

### 1.3 微信转发导入记录（Android、Mac）

微信「转发到其他应用」提供的 ZIP 只读取聊天文字：Android 从系统分享收到（`ACTION_SEND` 或只带一个文件的 `ACTION_SEND_MULTIPLE`），Mac 由共享扩展 `top.jinso.tacit.share` 收到（激活条件：恰好一个符合 `public.zip-archive` 的附件），复制进 `~/Library/Application Support/tacit/wechat-inbox/`（先写 `.partial` 再改名为 `.zip`），采集端读完即删。Mac 应用另以 `LSHandlerRank = Alternate` 登记 `public.zip-archive`，在访达里打开的 zip 走同一导入，但不删除原文件。每条消息以 `kind = "event"` 和 `capture = {"method":"file"}` 存入，导入标记是 `context.extra.import = "forward"`。两端字段相同，只有下列取值不同：

| | Android | Mac |
| --- | --- | --- |
| `source` | `android.wechat` | `mac.wechat` |
| `context.app` | `com.tencent.mm` | `com.tencent.xinWeChat` |
| 解析时区 | 手机当前时区 | Mac 当前时区 |
| 拦截密钥 | 写入本机加密库前 | 进入待发送队列前 |

ZIP 里取 `聊天记录.txt`、`Chat History.txt` 或 `聊天記錄.txt`，优先读根目录里的同名文件，再找子目录。都没有时取拆出消息最多的 `.txt`。时间行接受中文界面的 `2026年12月1日 10:21`，以及英文界面的 `2026-12-1 10:21` 和 `2026/12/11 10:21`（手机微信 8.0.80），可带补零和多余空格；纯媒体的占位有 `[图片]`、`[视频]`、`[Image]`、`[Photo]`、`[Video]`。

- `t_start` 是按设备当前时区解析的消息分钟，秒和毫秒为 0，无 `t_end`。
- `title = "微信 · <chat> · <who>"`，压成一行，按 Mac 的 `Text.clamp` 规则截到 200 字符。`who` 为本人时写「我」，否则写发言人原名。
- `body` 是去掉首尾空白（含全角空格）的消息正文，保留中间换行。纯图片、纯视频跳过。文字、链接、文件名和表情保留。
- `context = {"app":"<见上表>","chat":"<chat>","extra":{"sender":"<who>","from_me":0|1,"group":0|1,"import":"forward"}}`。除本人外至少有两位发言人，或聊天名与唯一的另一位发言人不同，`group` 为 1，否则为 0。
- `source_ref = "wxf:"` 加 SHA-256 十六进制小写前 24 位。哈希输入是 `[chatKey(chat), from_me ? "\u0001me" : sender, minute, body, occurrence].join("\u0000")` 的 UTF-8 字节。`chatKey` 删除全部空白，与 `hub/src/chat.ts` 一致。`minute` 是导出文件里原样的本地分钟，写成 `yyyy-MM-dd HH:mm`。`occurrence` 是本批相同发言人、分钟、正文按文件顺序从 0 起算的十进制序号。
- 按上表的位置拦截密钥并填写 `sensitivity`、`redactions`，之后由现有上传队列同步。解析、跳过规则和稳定键共用样例见 `schema/fixtures/wechat-forward.json`，两端都跑。

## 2. 插件协议

第三方数据源的清单、安装、更新和卸载规范见 [plugins.md](plugins.md)。内置插件保留原来的来源名；扩展插件使用 `ext-…` id 和 `plugin.ext_…` source 命名空间。Mac 和 Windows 的设置页暂时收起新插件安装入口。已安装的插件都从清单生成配置表单（`access.readFiles` / `access.readDirectories` 对应原生文件/文件夹选择器），安装和更新确认后均停用，由用户开启。

`source` 以 `plugin.ext_` 开头且 `context.extra.ai_session` 为数字 `1` 的记录按 AI 会话处理，写入时须提供稳定的 `source_ref`，来源名由运行器从插件清单的 `name` 写入 `context.extra.plugin_name`。

插件是一个可执行程序（内置插件放在 `plugins/<名字>/`，第三方本地插件放在任意本地目录）。Windows 的第三方插件在 QuickJS WebAssembly 中使用受限文件读取接口，Mac 的第三方插件在系统只读沙箱中运行。插件**一次性运行**：读增量、输出、退出。由采集端（或开发期的 `hub run-plugin` / `hub plugin-run`）定时调用。

```
<plugin> --device <设备ID> [--state <state.json>] [--since <RFC3339>]
```

- **stdout**：每行一个 JSON，两种：
  - `{"type":"record","record":{…RecordV1}}`
  - `{"type":"checkpoint","state":{…任意 JSON},"release":["/abs/path", …]}`，最后输出一次，代表"处理到这里了"。`release` 可选，列出这次已经完整读完、可以删除的缓冲文件。
  - 内置 `agent-sessions` 的记录可带 `context.extra.session_turn_ms`，用逗号分隔每个说话人标记相对 `source_ref` 所在 UTC 整点的毫秒数，正文里引用的标记用 `-1`。后台用它核对恢复时重新分批的已删除消息，不把引用拆成独立消息。旧记录可省略。
  - 同一批可带内部字段 `context.extra.session_turn_keys`，按真实消息顺序用逗号分隔，不给引用标记分配键。每项是来源与会话范围内、在截断和脱敏前生成的 32 位十六进制摘要，旧待发送消息缺键时用 `-`。Copilot 可附带已核实的另一时刻、对应摘要和请求答复摘要，千问办公可附带存储来源、同文摘要、扫描时间和同文序号。仅原始会话名本身以恢复后缀结尾时写 `session_ref_literal: true`。这些字段不替代记录 ID，也不用于对外查询。
  - 内置会话恢复时按已存原文和删除标记逐条排除重放，保留其余消息并重建时间、标题、标记。历史迁移和文件导入遇到需要拆分的原文时整条拒收，避免在剩余内容上套用旧版整条修正。
  - 内置 `agent-sessions` 的 checkpoint 可带 `"sessionWarnings":{"unrecognized":50,"damaged":2}`。两项均可省略，分别计数未识别的合法 JSON 行和损坏行。某个文件至少有 20 行未识别且无已识别行，或本轮至少 50 行未识别且占非空合法 JSON 行的一半以上时，报告本轮未识别总数。runner 将计数转成运行摘要的可选 `warnings: string[]`，摘要不含日志原文或路径。
- **stderr**：日志。**exit 0** 表示成功；非 0 时 runner 丢弃这次的 checkpoint，记录已发的照常入库（靠 `source_ref` 去重）。
- **state 文件插件只读不写**。runner 在 hub 接收成功后把最后一个 checkpoint 写进 state 文件，下次传回来。这样采集失败不会丢数据。HTTP 模式下 hub 返回 503（库忙）时，runner 退避重试 5 次（合计约 8 秒），仍失败才算这次运行失败。
- 首次运行（没有 state）默认只回溯 7 天，`--since` 可覆盖。已有 state 时再传 `--since` 表示从该时刻起重新读取（采集端的"重新导入最近 7 天""导入全部历史"）：插件忽略增量游标重读该时刻之后的数据，已入库的靠 `source_ref` 去重，输出的 checkpoint 不能把游标倒退。没有历史可回溯的插件（shell 只读缓冲）由采集端不传 `--since`。
- 第三方插件不联网、不调模型、不写任何文件、不启动子进程，由 macOS 沙箱强制；明确读取范围见 plugins.md。内置插件可在 `os.tmpdir()` 临时复制数据库或暂存加密的会话消息，在退出前清理；也可以在数据目录的 `buffer/` 下把自己的缓冲文件改名"领走"（例如 `shell.jsonl` → `shell.<ULID>.pending.jsonl`）。
- **缓冲文件的清理**：第三方插件不得发出非空 `release`，不能借宿主删除文件。内置插件的 runner 只在插件 exit 0、全部批次被 hub 接收、state 已落盘之后，才删除 `release` 里的文件。路径解析后必须位于 `<数据目录>/buffer/` 之内，否则拒绝删除并报错。失败时这些文件保留，下次重读，靠 `source_ref` 去重。这样缓冲里的明文最多留到下一次成功运行。
- Mac 采集端在同机模式用 `--hub <url>` 把记录送到后台的 `POST /v1/ingest`，在远端模式用 `--transport stdio` 交给设备通道。已安装的第三方插件由 `plugin-run` 在沙箱中执行，管理令牌由宿主持有。开发用的 `run-plugin` 也支持直接写入测试库。
- 内置插件只用 `packages/record`（相对路径导入）和 Bun / Node 内置模块，还可用 `packages/i18n` 读取命令行语言并输出对应文案。第三方本地插件自带所需模块。Mac 可使用沙箱允许的 Bun / Node 接口；Windows 支持的只读接口和路径范围见[插件开发说明](zh/plugins.md)。

## 3. Hub 接口

管理、网页和 MCP 接口只监听 `127.0.0.1`，默认端口 `47823`（可改，见 3.1），所有请求带 `Authorization: Bearer <token>`。设备配对和同步走单独的加密局域网端口（默认 `47824`，见 6.3）。

### 写入

`POST /v1/ingest`

```json
{ "device": "mac", "records": [ { …RecordV1 } ] }
```

响应 `200`：

```json
{ "accepted": 12, "duplicates": 3, "rejected": [ { "index": 5, "errors": ["/t_end must be string"] } ] }
```

- 逐条校验，坏的一条不影响其他条。
- 幂等：`id` 已存在，或 `(source, source_ref)` 已存在，算 duplicate。
- 墓碑：被删除过的 `id` 或 `(source, source_ref)` 算 duplicate，不再入库。
- Mac、Windows 手动补转每场提交一条转写，并在 HTTP 或设备 `ingest` 请求顶层指定 `verify_audio_duplicate: true`。回执的 `verified_duplicates` 只统计本次重复提交中，仍有原记录且记录编号、设备、录音来源与来源键、起止时间、脱敏后正文和敏感性都相符的条数。确认这次选择需要 `accepted = 1` 或 `verified_duplicates = 1`。信箱里的手动补转回执只复用于完全相同的请求。
- 写库前做密钥拦截，替换成 `[已脱敏:类型]`，`redactions` 累加，`sensitivity` 若原为 `normal` 且有替换则改为 `redacted`。
- 仅对 `mac.clipboard`，正文去掉首尾空白后若整体为 8–64 字符、无空白且包含大写、小写、数字、符号中至少三类的单个词（排除 URL、邮箱、文件路径、纯数字和纯字母），按密码拦截，标题和正文中的该词替换为 `[已脱敏:密码]`，数量照常累加；其他来源不使用此规则。
- hub 填 `t_received`。
- Mac 和 Windows 本机后台的窗口截图分别使用独立的 `mac.screen` 和 `windows.screen` 事件，`context.extra.visual_frame = 1`，无结束时间，不增加前台时长。标题保留过滤后的画面推测或截图时间，正文为空。图片仅在授权后加密保存在采集设备上，不进入记录载荷，图片到期不删除标题。
- `mac.screen` 和 `windows.screen` 的正文保留 48 小时，以 `t_end` 为准，缺省或无法解析时用已存的开始时间。到期后后台批量清空正文和全文索引中的正文，只按标题命中，保留活动的应用、标题、网址、起止时间和读取方式。过期时间存于 `context.extra.body_expired_at`，不留删除墓碑。独立备份和导出保留各自保存时的内容。
- 延迟上传或导入的屏幕记录如果已过期，入库时只保存空正文、过期时间和原始正文哈希。搬迁批次和用户导出通过 `content_hash` 携带已过期版本的原始哈希，重复记录依此核对。更早的导出若只保留了过期标记，原始哈希无法恢复，也不能用来确认重复。
- 已发往中转信箱且尚未取走的原文读取回执可能仍有旧屏幕正文，只有配对设备能解密，信箱默认最多保留 30 天。
- 早期保存的事项引用和保留 7 天的加密模型调用快照可能仍含屏幕原话，当前整理只使用屏幕标题。
- 逐句修正的根、有效版本、原句和单行差分在同一写事务内核对。原句与当前版本保存的原行比较。整篇按现行规则脱敏后，再与同样脱敏后的当前版本核对其余各行。格式错误返回 400，归属或权限错误返回 403。版本或原句不符返回 409，附 `current_revision_id`、`current_text`。根已被删除时两个字段为 null，当前版本没有该行时只有文字为 null。字段受现有私密和设备权限约束，经信箱的冲突回执见 6.8.5。单条 `POST /v1/records` 和单条 `ingest` 用响应状态，批量 `ingest` 保持逐条回执，在 `rejected[]` 内提供 `status` 和可选 `conflict`。同一提交重试复用记录 ID。旧后台忽略此字段，按整条修正接收。
- 逐句改说话人按上一条同样核对根、有效版本、原句和权限，另外核对这行的原说话人标记，不符返回 409（回执字段与逐句修正相同，原因同为 `/corrects 转写版本已更新`）；整篇脱敏后只允许这一行的说话人标记不同。不认识 `conversation_speaker_correction` 的旧后台（含只认识逐句修正的版本）按整条修正接收，正文照样生效，只是没有“已修正”标记和原说话人。

### 读取（网页和后续的 MCP 用）

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/v1/records?from&to&device&source&q&limit&cursor` | 时间倒序；`q` 走全文检索；`cursor` 分页；默认不返回 `body`，`?body=1` 才返回 |
| GET | `/v1/records/:id` | 单条，带 body，带挂在它上面的修正 |
| GET | `/v1/quote-marks` | 可按 `q, from, to, source, cursor` 查公开重点原话。时间和来源取原始记录，关键词按空白拆分，全部匹配所标文字。返回 `{ marks, next_cursor }`，每页最多 20 条。 |
| GET | `/v1/quote-marks/:id` | 重新核对可见性，返回原记录、所选版本、选区和原话。标记撤下后返回 404。 |
| GET、PUT | `/v1/quote-marks/selection` | 用 `record_id, version_id, start, end` 查询选区状态。写入时在 JSON 中另传 `marked` 布尔值，同一选区重复提交结果相同。选区为原始正文 UTF-16 半开区间，沿用 `records.quote` 的长度和字符边界。 |
| GET | `/v1/saved-passages/status` | 本机记录库所有者可查询有无摘录及待核对项，返回 `{excerpts,pending}`。整个 `saved-passages` 接口组均禁配对会话、AI 工具和已冻结库，不缓存响应。 |
| GET | `/v1/saved-passages` | 默认列屏幕摘录，按 `record_id` 缩小来源，按 `note_id` 查该笔记的转写引用。沿用重点原话的 `q, from, to, source, cursor`，每页至多 20 条，返回 `{passages,next_cursor}`。 |
| GET、DELETE | `/v1/saved-passages/:id` | 读取时复核来源及关联笔记。移除只撤下摘录或引用，保留原记录和独立笔记。已撤下的请求编号不能重放创建。 |
| POST | `/v1/saved-passages` | 屏幕正文到期前，用请求 `id`、`record_id, version_id, current_version_id, start, end, text` 复核公开选区，按 UTF-16 半开区间保存这段文字及出处。不会延长整条正文和普通标记的期限。 |
| POST | `/v1/saved-passages/note` | 同一组选区及版本字段加 `note`，以 `note.id` 去重。在同一事务写入补写和到转写版本的引用。仅能核对录音来源、音轨、版本和时间的单句可回听，播放时再次复核。 |
| POST | `/v1/records` | 手动补写或修正（body 是一条 RecordV1，`source` 必须是 `manual.*`） |
| DELETE | `/v1/records` | 管理令牌；`{ ids: [ULID] }`，每批 1–100 个；同一事务清理引用并连带删修正，返回 `{ deleted }`（含修正数量），不存在的 id 忽略 |
| DELETE | `/v1/records/:id` | 真删：记录、全文索引一起删，留墓碑（只存 id、source、source_ref、内容哈希、删除时间） |
| POST | `/v1/privacy/forget/preview` | 管理员提交 `{ minutes }`（1–1440 的整数），返回 `{ minutes, from, to, count, selection }`。以中枢当前时间为终点，按发生时间查所有设备已入库的原始记录，跨界整条计入，数量包含关联修正。恰在起点结束的早期时段排除。 |
| POST | `/v1/privacy/forget` | 提交预览的 `{ minutes, to, selection }`。事务内再次核对完整记录集合，成功返回 `{ deleted }`。预览失效返回 409，客户端重新预览并请用户确认。 |
| GET | `/v1/health` | 不需要 token |

读取已过期的屏幕原文时，`/v1/records?body=1` 和 `/v1/records/:id` 返回 `body: ""` 和 `body_expired: true`。原话核对返回 `text: ""` 和 `body_expired: true`，对应的重点标记随正文撤下。

### 网页

- hub 在 `/` 下提供 `web/dist` 的静态文件（不需要 token），未知的非 `/v1/` 路径回退到 `index.html`。
- 网页调用 API 时带 Bearer token。token 通过 URL 片段交给网页：`bun hub/src/cli.ts open` 打开 `http://127.0.0.1:<端口>/#token=<token>`，网页读取后存进 `sessionStorage`，并立刻从地址栏清掉片段。片段不会发给服务器，也不会进浏览器历史里的请求日志。
- **所有请求都校验 `Host` 头**，只接受 `127.0.0.1:<端口>` 和 `localhost:<端口>`，其他一律 421，防止 DNS 重绑定。

### 3.1 设置（网页和 Mac 设置页用，`hub/src/settings.ts`）

端口来源（`hub/src/hub-json.ts` 的 `resolvePort`，中枢、`cli.ts open`、MCP 客户端共用）：环境变量 `RA_PORT` > `<数据目录>/hub.json` 的 `port`（1024–65535）> `47823`。采集端 `Config.load` 的顺序是 `--port` > `collector.json` 的 `port` > `hub.json` 的 `port` > `47823`；安装准备（`hub/src/setup.ts`）的健康检查也读 `hub.json`。

错误一律 `{ "error": "<中文说明>" }`：参数不合法 400，状态冲突 409，写文件或钥匙串失败 500（不带细节）。所有接口撞上别的进程的写锁时返回 503 `数据库忙，稍后再试`：中枢单线程，`serve` 只等锁 300 毫秒，调用方稍后重试。请求体只接受列出的字段，多余字段 400。

| 方法 | 路径 | 请求 | 响应 |
|---|---|---|---|
| GET | `/v1/settings/hub` | — | `{ port, listen: "127.0.0.1", lan, locked }`；`port` 是本机管理端口，`lan` 为局域网设备端口实际监听状态（见 6.3），`locked` 为 true 表示设了 `RA_PORT` |
| PUT | `/v1/settings/hub` | `{ port }`，1024–65535 的整数 | `{ port, restarting }`。先在 127.0.0.1 试绑定新端口，再原子写 `hub.json`（保留其他字段），响应发出约 300ms 后中枢退出，launchd KeepAlive 用新端口拉起。和当前端口相同时只写文件，`restarting: false`。被占用 409「端口 N 已被占用，请换一个」；设了 `RA_PORT` 时 409「端口由环境变量 RA_PORT 固定…」 |
| GET | `/v1/settings/models` | — | `{ tiers, config_error, keys, model_keys, revision, providers, openai_presets, tier_info }`，见下 |
| PUT | `/v1/settings/models` | `{ tiers: { minute, hour, day }, credentials?, revision? }`，每档 `{ provider, model, base_url?, reasoning_effort? }` | 同 GET。三档都要给，规则和读取 `models.json` 相同（`validateTiers`）；原子写回，下一次模型调用生效 |
| POST | `/v1/settings/models/local` | `{ base_url }`，无凭证、查询参数和片段的本机 HTTP(S) 地址 | `{ models: string[] }`，通过兼容接口 `/models` 读取、去重和排序；空数组表示服务正常但没有模型。5 秒超时，不发送 key，不跟随重定向；连接或响应异常 503。需要与其他设置接口相同的鉴权 |
| POST | `/v1/settings/models/test` | `{ tier, config?, key? }`；`config` 是一档未保存的配置，不给就用已保存的 | `{ ok, ms, provider, model, error }`。最小提示调用一次，要求返回 `ok=true`，只验证连接与输出格式，超时 60 秒，`error` 已脱敏、≤300 字；不写 `llm_usage`。同一时间只跑一个，否则 409 |
| PUT | `/v1/settings/keys/:provider` | `{ key }`，8–1024 个可见 ASCII，不含空格、`"`、`\` | `{ provider, set: true }`；写钥匙串 service `tacit`、account `provider:<provider>`（已有则覆盖；兼容读取旧 `record-anything`） |
| DELETE | `/v1/settings/keys/:provider` | — | `{ provider, deleted }`；`deleted` 为删除前是否存在 |
| GET | `/v1/settings/general` | — | `{ inject_tokens, ask_done_days, archive_days, timeline_polish, timeline_overview, daily_token_limit, language, defaults, ranges, model_usage }` |
| PUT | `/v1/settings/general` | 七个设置字段中任意几项 | 同 GET。空请求、未知字段及非法值返回 400，整份不写 |
| GET | `/v1/settings/agents` | — | `{ tools: [{ id, label, installed, connected, partial, latest_query?: { at, ok, returned } }], other_mcp: { command, args } }`。`latest_query` 只给最近一次查询的时间、是否成功和是否有结果编号，排除追加，不含查询词或内容。`tools` 只列能自动连接的工具：Claude Code、Codex、Claude Desktop、Antigravity、Qwen Code、Kimi Code（`kimi-cli`）、CodeBuddy、Qoder CLI（`qoder`）和 DeepSeek Harness（`deepseek-harness`）。MCP 已登记时状态为 `connected`（2026-11-27 起不再写会话开始钩子），登记了但在工具自己的配置里被停用时为 `partial`。`other_mcp` 是“其他 AI 工具”的标准 stdio 配置项，和自动连接用同一条启动命令，工具 id 为 `mcp` |
| PUT | `/v1/settings/agents/:id` | `{ connected }` | `{ tools, note }`。每项和 GET 一样保留最近的查询状态，重连时不清空历史。等同 `cli.ts agents install\|uninstall --tool <id> --yes`。不支持自动连接的工具返回 400，找不到要连接的工具时返回 409，写配置失败返回 500。Codex 连接后的 `note` 提醒首次批准。Desktop 和 Antigravity 的 `note` 提醒重开应用 |

- `model_keys` 是按地址保存的 `[{provider, base_url, slot, set}]`。地址区分协议、主机、端口和路径，去掉结尾的斜杠和对应接口路径。`set` 为布尔值，查询失败为 `null`。`models.json` 的可选 `bindings` 只含前三项。旧文件没有此项时，只给同接口下唯一的非本机地址匹配旧密钥。显式空数组禁止推断。没有匹配地址的调用返回 `key_unbound` 并提示用户为该地址填写密钥。
- 测试的 `key` 只供当次请求使用。保存时 `credentials` 按任务名传入要更换的密钥，同一地址只能给一种值。先分别写入随机的 `provider:model-<32 位十六进制>` 账号，再原子替换配置。提供 `revision` 时，若与当前配置的版本不符返回 409。测试、保存和删除密钥互斥。模型目录、后台整理和手机复制沿用相同地址匹配规则。写入时先同步新文件，替换后再同步所在目录，确认成功才移除被替换的旧密钥。
- 旧入口的 `:provider` 可以是 `anthropic`、`openai-compatible`，不明确或已使用新绑定时写入会返回 409。删除也接受已登记的 `slot`。Mac 本机的 key 只进钥匙串：不出现在响应、错误信息、日志、文件和 `security` 的进程参数里（经 `security -i` 的 stdin 传入）。
- models 的 GET 字段：`tiers` 当前三档（`models.json` 不存在时是代码默认值；文件不可读或无效时，`config_error` 给出原因，`revision` 为 `null`，更新模型与改动密钥都会返回 409。先恢复原文件，以免丢失密钥引用。服务端首次配置不受影响）；`keys` 形如 `{ "anthropic": true, "openai-compatible": false }`，查询钥匙串失败时为 `null`；`providers` 是 `[{ id, label, needs_key, base_url, models? }]`，`base_url` 为 true 表示该后端可填 `base_url`，`models` 是换到它时先填上的三档模型名（`openai-compatible` 没有）；`tier_info` 是 `{ minute: { label, description }, … }`。
- `reasoning_effort` 仅适用于 `openai-compatible`，可选 `none`、`low`、`medium`、`high`；省略表示跟随模型，不发送此参数。连接测试与实际整理使用同一份配置；服务和模型可能不支持某个强度，客户端不承诺统一能力。旧配置无需迁移。
- 本机地址只是连接位置，不保证推理不转发到云端；本次接入不改变 private 内容排除规则。Mac 和网页通过同一个列表接口读取，区分未连接、读取失败和空模型列表。本机连接不提示填写 API key。
- 账号登录类后端（`claude-cli`、`codex-cli`）只调用本机已登录的命令，不需要 key，不接受 `base_url` 或 `reasoning_effort`。
- general 存在 `distill_state` 表的 `general_settings` 键里。使用时现读，缺省或无效取默认值，改完不需要重启。
- 管理与网页接口只监听 `127.0.0.1`，没有对外开放管理端口的开关；存在未过期配对邀请或已配对设备时才开放加密的局域网设备端口（见 6.3），`lan` 反映该端口的实际监听状态。

通用设置字段与默认值：

- `inject_tokens` 200–4000（默认 800）、`ask_done_days` 1–30 使用天（默认 3）、`archive_days` 1–90 使用天（默认 7），都是整数。
- `timeline_polish` 为 `after_segment`（默认）、`hourly` 或 `nightly`。`timeline_overview` 为 `hourly`（默认）、`every_3h` 或 `nightly`。
- `daily_token_limit` 为 1–1,000,000,000 的整数，单位为 token，默认 `null` 表示不限。`language` 为 `"zh"` 或 `"en"`（不存 `"auto"`）：已有数据库升级迁移为 `"zh"`，全新数据库未设置时默认 `"en"`（服务端模式可用 `TACIT_LANGUAGE` 覆盖；Mac 管理设备首次连上或切换语言时会写入其解析后的语言）。`defaults` 返回全部设置的默认值，`ranges` 返回整数设置的上下界。
- 记录正文里的说话人标记（`我`、`对方 N`、`[我]`、`[AI]`、`[HH:MM:SS] 我：`）为稳定存储协议，任何语言下写入新记录均沿用该格式，仅在客户端展示时按界面语言替换显示标签（英文：`Me`、`Speaker N`、`Others`），复制原文保留存储文本。
- `model_usage` 只读，包含 `days_with_usage`、`average_daily_tokens`、`average_daily_timeline_tokens` 和 `today_tokens`。窗口包含今天和之前六个本地自然日，按有已知 token 数的日期平均，输入和输出合计。时间线部分统计 `day`、`day_polish`、`day_brief`，使用相同的天数作分母。排除 `connection_test`，旧整理调用的空任务名计入总量。无数据时两个平均值为 `null`，今天没有已知用量时 `today_tokens` 为 0。

登记的启动命令都是 `<bun> --config=/dev/null --no-env-file <repo>/hub/src/cli.ts mcp --tool <id>`，Bun 与入口用绝对路径，Windows 上是 `--config=NUL`。AI 工具在用户打开的项目文件夹里启动它，前两个参数让 Bun 不执行那里 `bunfig.toml` 的 `preload`、不读 `.env`。2026-12-17 以前的登记没有这两个参数，升级时（`hub/src/relocate-install.ts`）改写全部自动连接的工具，含 `CODEX_HOME`、`CLAUDE_CONFIG_DIR` 指向的位置，条目上的其他字段和停用状态不动。没改成的显示 `partial`。手动粘贴到其他工具的配置改不到，要重新复制一次。

在 Claude Code、Codex 和 Claude Desktop 里登记的服务名是 `tacit`（工具名形如 `mcp__tacit__search`）。0.2.0 以前叫 `record-anything`：升级时（`hub/src/relocate-install.ts`）把本应用登记的旧条目原位改名，Codex 的工具审批子表和 Claude Code 用户设置里 `mcp__record-anything…` 的权限规则一并改名；设置页连接或断开时也会移除本应用的旧条目。同名的他人条目不动。

Claude Desktop 的 MCP 配置写入 `~/Library/Application Support/Claude/claude_desktop_config.json` 的 `mcpServers.tacit`，工具 id 为 `claude-desktop`。不写 token、不登记 hook、不采集 Desktop 聊天记录。保留其他连接器和偏好；写前备份，原子替换；同名非本工具配置拒绝覆盖。路径过期显示 `partial`，重新连接修复。默认 `agents install` 接入 Claude Code 和 Codex，其他自动工具通过 `--tool` 单独接入。默认 `uninstall` 也处理 Claude Desktop 和 Antigravity 遗留的配置。读取及用户明确要求的追加沿用 4.6，审计 tool 为 `claude-desktop`。

Antigravity 自动连接使用 `~/.gemini/config/mcp_config.json` 的 `mcpServers.tacit`，技能装在 `~/.gemini/config/skills/tacit/SKILL.md`（2026-12-17 起）。升级时给已连接的补装一次，补过后在 `app-setup.json` 记 `antigravitySkill: true`，之后只更新已有的那份。

国内命令行工具（2026-12-15，仅 Mac）直接改各自的用户级 MCP 文件，保留其他配置和本条目上用户加的字段，写前备份、原子替换，同名非本工具配置拒绝覆盖：Qwen Code 写 `$QWEN_HOME` 或 `~/.qwen/settings.json`；Kimi Code 写 `$KIMI_CODE_HOME` 或 `~/.kimi-code/mcp.json`（只认这个数据目录，旧版 Kimi CLI 不算已安装），`enabled: false` 在重新连接时去掉；CodeBuddy 按它自己的顺序写第一个已存在的 `~/.codebuddy/.mcp.json`、`~/.codebuddy/mcp.json`、`~/.codebuddy.json`，都没有时新建第一个（`CODEBUDDY_CONFIG_DIR` 替换 `~/.codebuddy`）；Qoder 按找到的命令分别写 `~/.qoder/settings.json`（`qodercli`）和 `~/.qoder-cn/settings.json`（`qoderclicn`）；DeepSeek Harness 在 `$DSH_HOME` 或 `~/.dsh/cordis.patch.yml` 末尾加一段带 `# >>> tacit` / `# <<< tacit` 标记的 `insert`（插件 `@deepseek-ai/dsh-mcp-client`，`serverName: tacit`），断开时只删这一段，文件只剩空内容时删除。预览只说登记或移除，不打印这些文件原文。

2026-11-27 起不再在会话开始时带入：连接、断开和升级（`relocate-install`）时，从 `~/.claude/settings.json`、`~/.codex/hooks.json` 的 `hooks.SessionStart` 和 `~/.gemini/config/hooks.json` 的 `tacit.SessionStart` 删掉任何 `…/hub/src/cli.ts hook session-start` 命令，同组其他钩子保留，空组、空 `hooks` 一并删掉；同名但不含该命令的钩子组不动。升级时已连接的 Codex 只补上 `project` 的 `approval_mode = "approve"`，其他工具的规则不增不改。`hook session-start` 命令保留为空操作：不读输入、不输出、退出 0。

“其他 AI 工具”用 `{ "mcpServers": { "tacit": other_mcp } }` 展示可复制的 JSON，并分开显示同一份命令和参数。用户将配置填进工具后重开生效，Tacit 不检查或写入该工具的配置，项目进展由 AI 调用 MCP 的 `project` 获取。

## 4. 提炼层（v1）

整理写入前只保留能引用输入记录的事实；`inference` 的置信度必须小于 0.8，否则丢弃并计入 `dropped_invalid_inference`。不改写为已定，也不虚构较低置信度。用户事实不能被模型作废；替代事实被过滤时，原事实也不能因此作废。此校验不等于语义准确率保证。

### 4.1 进程与节奏

- 提炼是独立进程：`bun hub/src/cli.ts distill [--once] [--backfill [--from YYYY-MM-DD --to YYYY-MM-DD]]`，和 `serve` 共用同一个加密库（`HubDB`）。等锁时间：`serve` 300 毫秒（撞锁返回 503），提炼进程 30 秒，插件 runner 等其他入口 5 秒。读接口里顺带的写入（审计、待确认的 stale 标记、音频同步时的补问和清理）不等锁，撞锁跳过，下次再写。提炼进程崩溃不影响 ingest。常驻时每 5 秒看一次请求队列（4.8），常规轮次仍按 15 分钟。
- 节奏：每 15 分钟做一次“切片 + 归线程”（CLI 后端一次调用开销大）；按小时更新活跃线程和项目。今天的段安静满 30 分钟后，默认在每 15 分钟快轮合成一批，只润色该批，并附最近五段已润色的标题和描述。段保留草稿锚点和原文成员。整点单独检查当天概述，输入仅为已润色且有在场时长的段的标题、描述、项目名。输入没变就跳过，失败可独立重试。日期跨天后，按 `needs_regen` 用原全天流程收尾。
- 首次启用时 `distill_state.cursor_ms` 设为启用时刻，增量只处理之后的记录。`--backfill` 对之前的全部记录**按天**做一次批量整理：每天先规则切片，再一次调用归线程，最后统一合并项目。只跑一次，跑完写 `distill_state.backfill_done`。按日期范围的整理（`--from/--to` 或 4.8 的 backfill 请求）不看也不写这个标志，可以对任意范围重复执行。
- `sensitivity = private` 的记录照样切片，但正文不进任何模型调用；片段里只给模型看"应用 + 时长"。

### 4.2 表（`user_version` 2，迁移前自动备份库文件为 `history.db.bak-v1`；之后的版本见 4.6、4.7、4.8）

```sql
frames(id TEXT PRIMARY KEY,            -- ULID
       t_start_ms INTEGER, t_end_ms INTEGER,
       key TEXT NOT NULL,              -- 规则分组键：repo:<path> | chat:<app>:<name> | host:<host> | app:<bundle>
       record_ids TEXT NOT NULL,       -- JSON 数组，按时间
       chars INTEGER, private INTEGER, -- private=1：含 private 记录
       status TEXT NOT NULL)           -- new | assigned | ignored（不够建线程门槛，只进日记）
assignments(frame_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL,
            method TEXT NOT NULL,      -- rule | llm | user
            confidence REAL)
threads(id TEXT PRIMARY KEY, project_id TEXT,
        status TEXT NOT NULL,          -- active | paused | done | abandoned | archived（见 4.7）
        title TEXT NOT NULL, brief TEXT, detail TEXT,   -- detail 是 JSON，见 4.3
        first_ms INTEGER, last_ms INTEGER, active_minutes INTEGER, sessions INTEGER,
        needs_regen INTEGER NOT NULL DEFAULT 1, updated_at TEXT)
projects(id TEXT PRIMARY KEY, name TEXT NOT NULL,
         confirmed INTEGER NOT NULL DEFAULT 0,
         keys TEXT NOT NULL,           -- JSON：{repos:[], hosts:[], chats:[]}，用于规则归属
         brief TEXT, detail TEXT, salience REAL, last_ms INTEGER,
         needs_regen INTEGER NOT NULL DEFAULT 1, updated_at TEXT)
facts(id TEXT PRIMARY KEY, thread_id TEXT, project_id TEXT,
      kind TEXT NOT NULL,              -- decision | rejected | open | next | inference
      text TEXT NOT NULL, reason TEXT,
      evidence TEXT NOT NULL,          -- JSON：record id 数组，至少一条
      confidence REAL, origin TEXT NOT NULL,  -- llm | user
      valid_at TEXT NOT NULL, invalid_at TEXT, superseded_by TEXT, created_at TEXT NOT NULL)
days(date TEXT PRIMARY KEY, brief TEXT, detail TEXT, needs_regen INTEGER NOT NULL DEFAULT 1, updated_at TEXT)
pending(id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,            -- project | merge | thread_done
        payload TEXT NOT NULL, created_at TEXT NOT NULL,
        resolved_at TEXT, resolution TEXT)   -- resolution：用户操作名，或 expired（到期自动结项）
distill_state(k TEXT PRIMARY KEY, v TEXT)   -- cursor_ms、backfill_done、now（当前状态 JSON）等
llm_usage(id TEXT PRIMARY KEY, at TEXT, tier TEXT, task TEXT, provider TEXT, model TEXT,
          input_chars INTEGER, output_chars INTEGER, input_tokens INTEGER, output_tokens INTEGER,
          ms INTEGER, ok INTEGER, error TEXT)
```

规则：
- 记录本身不写归属（`design.md` 3.4）。一条记录只属于一个 frame。
- **删除联动**：删记录时，从所在 frame 的 `record_ids` 去掉它（空了就删 frame 和 assignment）；引用它的 facts 直接删除（facts 是关于它的派生内容）；相关 thread、project、day 置 `needs_regen=1`。和删除记录在同一个事务里。
- facts 不修改原文：被推翻时写 `invalid_at`、`superseded_by`。`origin=user` 的 fact 不会被模型推翻。
- 项目先自动聚类再问：自动建的项目 `confirmed=0`，同时进 `pending(kind=project)`；确认、改名、并入、忽略都通过 4.5 的接口回写。

### 4.3 详细版与简略版

简略版的模型输入仅含标题和详细版，不另附事实列表或原始记录。用户纠错先使所属详细版失效；即使没有新活动，也先用当前有效事实更新详细版，再生成简略版。

日记和事项的活跃时长沿用 History 的原记录区间并集口径：重叠只算一次，瞬时记录和片段内空档不计；日记按中枢本地自然日裁剪。不同事项可能并行，各项时长不能相加当作全天用时。同名事项按 id 区分。

`threads.detail`（JSON）：

```json
{ "goal": "…", "progress": "…", "artifacts": { "files": [], "urls": [], "commands": [], "people": [] },
  "quotes": [ { "text": "…", "record_id": "…" } ] }
```

决定、否决、未决、下一步、推测存在 facts 表里，不放进 detail。`brief` 只能由 detail 和有效 facts 生成（`docs/rules/distill.md`），一两句。项目的 detail 同理：`{ "goal", "status", "people" }` 加上项目下的 facts。

项目详细版成功即保存，`needs_regen=0`，同时在 `distill_state` 写 `project_brief:<id>` 为 `true`。简略版失败后调度只补简略版；新的变化置 `needs_regen=1` 时先重做详细版。简略版成功后清掉待生成标记。每日时间线的当天概述（`detail.summary`）、活动段和依据在同一事务更新。

### 4.4 模型适配器（`hub/src/llm/`）

```ts
type Tier = "minute" | "hour" | "day";
interface LLMRequest { tier: Tier; task?: string; system: string; prompt: string; schema: object; timeoutMs?: number }
type LLMResult<T> = { ok: true; data: T; ms: number } | { ok: false; error: string; ms: number };
function complete<T>(req: LLMRequest): Promise<LLMResult<T>>;   // 每次调用写一行 llm_usage
```

- `user_version=9` 在现有 `BEGIN IMMEDIATE` 迁移事务中为 `llm_usage` 添加可空的 `task TEXT`，旧行保持 NULL；检查列是否存在，重复打开不重复添加。
- `task` 标记 `assign`、`thread_digest`、`thread_brief`、`project`、`project_brief`、`classify`、`conversation_summary`、`day`、`dedupe`。`day_brief` 仅用于识别旧用量。用量表只记录任务名及统计指标；运行记录保存的短期快照见文末。
- 状态接口 `GET /v1/status` 的 `hub.busy`：`{ since, total, by_route: { ingest, agent, web }, last_at }`。仅在内存中累计数据库忙返回的 503 响应，每个响应记一次；服务重启归零。`since` 为进程启动时间（ISO），`total` 为启动以来总次数；`ingest` 对应 `/v1/ingest`，`agent` 对应 `/v1/agent/*`，其余接口归 `web`。`last_at` 为最近一次的 ISO 时间，从未发生时为 null，所有计数初值为 0。不保存请求内容。不包含后台任务内部跳过写入或未返回 503 的锁冲突，也不是全天统计。
- Mac `collector-status.json` 新增 `hubBusy`（启动以来收到的 503 响应次数）和 `queuePeak`（启动以来内存队列实际保留条数的峰值，不超过容量），初值均为 0，重启归零。
- 状态接口 `GET /v1/status` 的 `llm_today` 保留 `total`、`by_tier`，新增 `by_task`：每项含 `task`、`calls`、`ok`、`failed`、`input_tokens`、`output_tokens`、`ms`。旧调用及未传任务名的调用归入 `task: null`；未知 token 用量仍为 null，统计日期与原档位统计一致。
- `llm_today.used_tokens` 是今天已知的整理输入和输出 token 合计，`llm_today.token_limit` 是上限，`null` 表示不限。达到上限时，`distill.cooldown` 为 `{ kind: "budget", until }`，到期时间为本地次日 0 点。调高到已用量之上或取消上限后立即解除用量冷却，提供商冷却继续按原到期时间判断。
- 配置 `<数据目录>/models.json`：`{ "tiers": { "minute": { "provider": "claude-cli", "model": "haiku" }, … } }`。provider 有 `claude-cli`、`codex-cli`、`anthropic`、`openai-compatible`（`base_url`）。API key 存在钥匙串（service `tacit`，兼容旧 `record-anything`，account `provider:<名字>`）或服务端 `secrets.enc`，不写进明文配置文件。未配置 `models.json` 时，Mac 端代码默认使用 `claude-cli`（haiku / sonnet），独立服务端模式不回退 CLI。
- **CLI 后端必须做到**：
  - 不保存会话：`claude -p --no-session-persistence`、`codex exec --ephemeral`；
  - 在 `<数据目录>/distill-work` 里运行（agent-sessions 插件会排除这个目录，双重保险）；
  - 不加载用户的 hooks、MCP、插件、设置；
  - 不给任何工具：只读沙箱，不能写文件、不能联网取数；
  - 提示词走 stdin，不出现在进程参数里；
  - 用 JSON Schema 约束输出；
  - 同一时刻只跑一个调用，单次超时 180 秒；当天整理放宽到 300 秒（上限）；
  - 认证与传输由本机已登录 CLI 自行管理，适配器关闭工具和多余系统说明以降低固定提示开销。
- **HTTP 后端（`anthropic`、`openai-compatible`）**：
  - `base_url` 末尾带接口路径（`/chat/completions`、`/messages`）时去掉再拼。
  - OpenAI 兼容格式把 schema 同时写进系统提示；服务拒收 `response_format` 返回 400 时去掉它重发，同一地址在本进程内之后不再带。正文开头的 `<think>…</think>` 解析前去掉。
  - 校验前按 schema 修补小偏差：去掉 `additionalProperties: false` 时多出的字段；枚举不收 `""` 但收 `null` 时把 `""` 改成 `null`；超出 `maxItems` 的列表截断。不改文字内容。
  - 仍不符合时，把不合格的路径和规则（不含内容）告诉模型重试一次，两次用量合计。
  - 失败信息带服务返回的错误类别（`error.type`、`error.code`、`base_resp.status_code` / `status_msg`），不带 `error.message`；HTTP 200 加非零 `base_resp` 也按失败处理。额度、频率限制按这些类别识别。
  - Anthropic 格式输出上限 16384 token；输入 token 计入缓存读写。
- CLI 后端输出不符合 schema 就当作失败，不重试，等下一轮再处理。

### 4.5 hub 管理接口（Mac 与本机网页）

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/v1/now` | `{ now: { brief, detail, updated_at, feedback } \| null }` |
| GET | `/v1/threads?status&project&limit&cursor` | 按 `last_ms` 倒序；默认只返回 brief |
| GET | `/v1/threads/:id?level=brief\|detail\|evidence` | detail 带有效 facts；evidence 再带引用到的记录（title + t_start，不带 body） |
| GET | `/v1/projects` 和 `/v1/projects/:id?level=…` | 同上 |
| DELETE | `/v1/projects/:id` | 管理令牌专用。成功返回 `{ removed: true }`。项目不存在时返回 404 和 `{ error: "项目不存在" }` |
| GET | `/v1/days/:date` | 某天的时间线 |
| GET | `/v1/timeline?project_id&before&limit` | 读取项目已整理的段，按天倒序分页 |
| GET | `/v1/timeline?thread_id&before&limit` | 按引用原文的现有事项归属筛选已整理的段，按天倒序分页，支持无项目的事项 |
| GET | `/v1/timeline?q&before&limit` | 段标题和修正后的描述匹配所有关键词，按天倒序分页 |
| GET | `/v1/timeline/record/:id` | `{ date, segment_id, thread_id? }`，定位记录所属的段。原文有但未入段时返回原始日期和空段 ID。仅当原文自身仍有可见、未拒绝的事项归属时才附带事项 ID，不从邻近段落推断 |
| GET | `/v1/projects/:id/context` | `{ threads }`，按项目进展（MCP `project`）的规则和预算选出的事项简略版，每项含 `open: string[]`，与项目进展使用相同的最新两条有效未决文字及 60 码点截断，不记 Agent 审计 |
| GET | `/v1/projects/:id/pending-evidence` | `{ records: [{ id, source, t_start }] }`，桌面项目页实时读取最近至多三条尚未进入事项简略版的公开工作记录。依据已确认项目归属及事项整理检查点，兼容未记录 `brief_frames` 的旧检查点。列表不含标题和正文；无符合条件的公开记录或无此项目时返回空列表 |
| GET | `/v1/projects/:id/pending-evidence/:recordId` | 复核该记录仍在项目的实时待整理列表中，成功后返回与单条原文相同的结构，只含公开版本。记录已删除、转私密或已退出列表时返回 404 |
| PATCH | `/v1/days/:date/segments/:id` | `{ description, t_start, record_ids }` 改写正式段或草稿，返回 `{ item }` |
| DELETE | `/v1/days/:date/segments/:id` | `{ t_start, record_ids }` 确认并真删正式段或草稿的整段原文，成功返回 `{ deleted }` |
| GET | `/v1/pending` | 当前待确认项。既有的事项完成提问保留在库中 |
| POST | `/v1/pending/:id` | `{ action: "confirm" \| "rename" \| "merge_into" \| "ignore" \| "done" \| "continue" \| "abandon", name?, target? }` |
| POST | `/v1/facts` | 用户手写 fact（`origin=user`），可带 `supersedes` 推翻一条已有的 |
| POST | `/v1/facts/:id/detach` | 这条 fact 不属于它的线程：证据所在、分给该线程的片段退回未分配并记进 `frame_rejections`，作废这条 fact 和证据全在这些片段里的 llm fact，下一轮由模型重新归属 |
| GET | `/v1/history/segments?from&to&device` | History 列表的活动段，只读已有提炼结果，不调用模型（见 4.5.1） |
| GET | `/v1/conversations/:id` | 一场录音的总结、可读段和当前原文，`id` 可为其中任一原始记录 ID |

对话详情的每个 `turns` 元素保留 `at`、`speaker`、`text`，可另带 `sources: [{ record_id, revision_id, line_index, start, end }]`，按该段的发言顺序排列。前三个字段与 `point_sources` 相同，指向同一回复中 `records` 对应版本从 0 起按 LF 分隔的原行，空行计数。`start`、`end` 是该段 `text` 内从 0 起的 UTF-16 区间，含起点、不含终点。去掉的口头禅、重复或识别噪声仍能在 `records` 中找到；可读段的范围只覆盖实际保留的文字。旧客户端可忽略 `sources`；旧后台省略该字段时仍可显示 `turns` 和 `records`。共用样例见 `schema/fixtures/conversation-readable.json`。

`turns[].spellings` 可选。每项为 `{ start, end, original }`，指向这段 `text` 中已经替换的词。区间与 `sources` 一样使用从 0 起的 UTF-16 单元，含起点、不含终点。校对前后等长，逐句来源范围不移动。点击词可查看 `original`。原文视图、复制原文、导出、搜索和 Agent 原文接口继续用原始文字。旧客户端可以忽略标记，旧回复没有标记时照常显示。

`GET /v1/conversations/:id` 与设备操作 `conversations.detail` 仅在原始转写编号已登记于 `cut_roots` 时返回 `records[].segment_cut: true`。旧客户端忽略此字段。Mac 只在选区涉及的原始转写都有标记时提供单段删除，旧后台省略字段时不显示。预览和提交仍须核对权限、版本与录音映射（6.14）。

原文的 `records[].line_corrections?` 携带 `[{ line_index, original_text }]`。只沿当前版本连续、已核对的逐句修正回溯，每行提供最近一次修改前的正文。旧整条修正中断回溯。既有原文读取权限和私密规则同样适用。

原文的 `records[].speaker_corrections?` 携带 `[{ line_index, original_speaker }]`。沿当前版本连续、已核对的逐句修正和说话人修正回溯（两种可以交错，`line_corrections` 的回溯也穿过说话人修正），每行取链上最早的原说话人，按规范写法给出；只有当前标记与它不同时才列出。改回原说话人即为撤销，是又一条说话人修正。可读版、单场总结输入、当天整理、问一问和 Agent 的 get（按原始 ID）都读有效版本的正文，因此用改后的说话人；Agent 的 search 按命中版本返回，旧版命中带 `superseded: true`（见 4.6）；Mac 录音按逐句说话人编号（`conversation_lines`）换称呼时，被改过说话人的行改按正文标记：改成某个“对方 N”时沿用这份原文里未改过的同一标记那句的说话人，没有就直接用标记。

**场内说话人名字**（共享样例 `schema/fixtures/conversation-participant-alias.json`）。`records[].participant_aliases?` 是 `[{ participant, name, alias_revision }]`。参与者编号为无前导零的十进制字符串；`name:null` 表示名字已清空。原文 `body`、原始记录导出和 Agent 的原文读取沿用存储标记。可读段的 `speaker` 是展示名，仍按原场和编号判定是否合段，逐句来源不变。应用复制和分享用展示文字。搜索单独匹配名字，返回当前版本的原句位置与展示文字，沿用记录的过滤和权限；全文索引继续只存原有字段。

`PATCH /v1/conversations/:id/participant-alias` 及设备操作 `conversation.alias.set` 的 v1 请求为 `{ v:1, record_id, revision_id, line_index, alias_revision, expected_alias_revision, name }`。HTTP 路径的 ID 与 `record_id` 一致。行号从 0 起。两种修订都是 ULID；`expected_alias_revision:null` 表示此前无版本。名字去掉首尾 Unicode 空白，为 1–32 个 Unicode 码点；空字符串撤名。控制字符、行或段分隔符、冒号、方括号、系统说话人标记和脱敏会改动的输入无效。按有效版本的原句推导编号，客户端不能指定要影响的根。过时版本返回 409。成功返回 `{ participant, name, alias_revision }`，重试同一写入仍可确认。权限沿用逐句修正，手机必须拥有录音，管理电脑可改可读取的录音。

正常打开旧库时，在同一个迁移事务中创建场范围与名字表，原始正文保留。Mac 和没有可信场 ID 的根以根 ID 为范围。新 Android 录音的 `context.extra.conversation_scene_id` 是本机 AudioLedger 的不透明 UUID，仅在录音的配对设备提交该根时建立范围，按设备隔离。范围扩展时已有名字可用于新根。真删时按仍有该编号原句的现存根保留名字，最后一条依据删除后清除名字与相关变更；普通和私密结果遵循既有读取限制。含私密根的范围及源于私密录音的名字不得下发或出现在公开的搜索结果里。

名字改动在同一事务撤下覆盖受影响根的旧总结。新总结的发言前缀用当前名字，原句编号照旧；保存和同步在途总结时同时核对各根的正文版本和场内名字版本。名字只随本场发言进入单场总结。


`now.updated_at` 记录当前展示摘要的生成时间。摘要缺少可信时间时返回 `null`。空缓存读取时直接查近 24 小时内已有简略版的进行中或暂停事项。近期有非私密活动等待切片、归类或生成摘要时，显示“有新活动待整理”，`updated_at` 为 `null`。无活跃事项的提示以本轮计算时间为准。

时间线按后台自身配置或系统时区的本地自然日整理；未固定时区（未设 `TZ` 且 `hub.json` 未设 `timezone`）的 macOS 本机模式下，运行中的本机服务和整理进程跟随系统时区切换。`detail.summary` 是 2–4 句、合计至多 160 字的当天概述，跨天收尾时沿用依据未变的概述，缺少有效概述时可从已展示且符合条件的活动详情中摘句。`detail.cutoff` 对今天是已处理段的最晚段尾，对已收尾日期是全天取材截至时间。`detail.items` 包含有可读内容的段；用户都有发言的几件事同时进行时各成一段、时间可以交叠，其余按主活动互不重叠。同一件事停顿、或被另一件用户参与的事打断不到 10 分钟，仍是同一段；靠短停顿接起来的 AI 会话和聊天满 50 分钟后到整点另起一段，录音不限。用户在一场录音里说过话，整场都算用户参与；不在会议里、用户也没说话的录音和没回复的聊天一样，不切碎用户正在做的事，没有别的事时才自己成段；隔十几分钟才来一条的零散消息不成段。群聊消息（`context.extra.group = 1`）前后 10 分钟左右用户没在群里说话、也没归到事项的，不成段，也不算进同时进行的段。跨天收尾后普通段最多 30 段，按开始时间保存，Mac 列表按时间倒序。每项包含 `id`、`title`、`description`、`t_start`、`t_end`、`active_seconds`、可选 `active_intervals: [{ start, end }]`、`sources`、`apps: [{ source, app }]`、`record_ids`、`devices`、`project_id` 和 `evidence`。`devices` 是段内 `record_ids` 对应原始记录的去重设备 ID，按字典序排列；旧投影可以没有这个字段。只有具备对应应用时 `app` 才有值；无项目时 `project_id` 为 `null`。时长取主活动实际覆盖的并集，排除空档。AI 会话按含真实用户输入的批次实际起止计在场时间，每条输入最多支持 30 分钟；批次跨度在输入数乘 30 分钟以内时保留实际区间，超限从可定位的输入时刻（无逐条时刻时用批次起点）分配上限。没有任何用户发言的后续批次是上一轮的回复，在发起段剩余的输入上限内接着计时。当前采集格式只有批次首末时间，不据此虚构逐消息时间；若有逐消息时刻，按用户输入到下一输入或该轮回复结束计，单轮同样上限 30 分钟。评测与发布检查会话按专用来源标记排除，不计时、不参与摘要，原文保留可搜索；与 Agent 指标共用默认排除工具集合。Codex `goal` / `user_goal`、Automation 调度、上下文交接、派给子 Agent 的任务说明，以及 `packages/record/session-text.ts` 识别的其他自动消息不算用户输入；夹在系统说明后面的用户原话保留。续跑结果优先并入当天已有同会话或同事项的用户发起段；没有发起段时可保留为零时长段（`t_start=t_end`、`active_seconds=0`），时间轴不画条，不参与当天概述。屏幕/应用骨架可作为原文成员，不扩张 AI 用户在场区间。`sources`、`apps` 只表示摘要实际引用的来源，交叠的背景应用不作为文字来源展示；原文成员不受此筛选影响。`detail.omitted_record_ids` 包括超限、无文字依据或模型省略的段中未被其他可见段包含的记录。旧 `detail.timeline` 继续提供 `{ start, end, text }`，Mac 时间轴使用 `items`。

- `quiet: true` 是已整理段、草稿段、查看设备投影和 MCP timeline 段的可选字段。模型返回 `request_only`、`empty` 或省略项，后台核实不了省略理由、但段文字和原文引用均通过校验时，发布该段并带此字段。重新整理时以本次结果为准。草稿段的 `quiet` 由规则给出：未归事项、不在会议应用里的录音段，停下超过 10 分钟且全部原话不到 40 `speechUnits`，用户改写过描述的除外。带 `quiet` 的段跳过当天概述，另按实际覆盖时长最多保留 30 段。
- `kind: "focus"` 是读取当日或往日时间线时生成的专注块。骨架记录按 `context.app` 归组，网页按 URL host 归组。同组首尾间隔至多 5 分钟的记录可连成一块，前台区间并集须满 20 分钟，块的时段与用户参与的草稿或已整理段的交叠并集至多 5 分钟。块带稳定的 `id`、`t_start`、`t_end`、`active_seconds`、`title`、`description`、`sources`、`apps` 和 `record_ids`。标题取前台累计时间最长的记录标题，描述按后台语言写「在前台约 N 分钟」或 “In front for about N min”。有保存结果时随 `detail.items` 返回，否则随 `drafts` 返回并沿用 `excerpt` 字段。查看设备收到同样的字段。专注块不入库、不占段数名额、不进整理或当天概述、不形成事项。

给人查看的 `GET /v1/days/:date` 及设备日投影中，活动和草稿可带可选的 `reading_group`，同一天内相等时表示同一 AI 会话的连续进展可合看。只作显示提示，不代替 `thread_id`、段 ID 或原文归属。旧数据缺少该字段时沿用事项分组。

本地今天的 `GET /v1/days/:date` 额外返回顶层 `drafts` 数组（可为空）。尚无整理结果时仍返回 `{ date, day_start?, day_end?, detail: null, drafts }`，草稿从当天开始取材。已有结果时按今天的切段核对已处理段的成员、重叠记录和活动边界。新段和有变化的段作为草稿显示，有变化的旧段沿用原 ID。迟到记录即使早于 `detail.cutoff`，也会参与核对。没有成员元数据的旧结果仍用截断时间裁取跨界记录。`omitted_record_ids` 记录不成草稿或模型省略、且未出现在其他段的记录。删除或修正时立即撤下受影响的文字和概述，保留其他段。

没有整理结果的往日，`GET /v1/days/:date` 按同一套切段返回 `{ date, day_start?, day_end?, detail: null, drafts }`，每项带 `late: true`，最多 30 段；这一天没有可成段的记录或专注块时仍返回 404。带 `?drafts=0` 时不为没整理的往日切段，只返回已保存的结果和补写，省略往日的专注块（月历一次读一个月）。配对设备可按 6.9.1 同步最近 29 个往日的同类草稿，Agent 视图不含这类草稿。

`GET /v1/days/:date` 可在顶层附带 `day_start` 与 `day_end` 两个带时区的 RFC 3339 时刻，表示该中枢自然日对应的半开区间 `[day_start, day_end)`；缺少可靠边界信息的旧历史数据可缺省，Agent 视图省略。新客户端按正在查看设备的本地自然日，用段的绝对开始时刻并结合必要的邻日投影组合展示活动与草稿，保留原时刻、时长以及段修正、段删除等写入操作对应的中枢 `date` 与段 `id`；跨时区当天概述复用该本地自然日内已整理的可见活动段，草稿不写进概述、不额外调用模型，确认中枢已生成的概述覆盖同一完整本地日区间且内容归属一致时可直接复用。

月历使用 `GET /v1/days/active?month=YYYY-MM` 或配对操作 `days.active`。可选参数 `time_zone` 是查看设备的 IANA 时区名。提供时，中枢在一次响应中返回这个本地月份有内容的日期，并在 `time_zone` 回传该时区。活动和原始记录按开始时刻归日，只有概述的日期须能确认完整日界。省略参数时沿用中枢日期。两种查询均沿用原有的可见范围。

草稿按开始时间正序返回，沿用现有的切段和 ID 锚点规则，不调用模型。每项有 `id`、`t_start`、`t_end`、`active_seconds`、可选 `active_intervals: [{ start, end }]`、`sources`、`apps: [{ source, app }]`、`title`、`title_kind?`、`excerpt`、`record_ids`、`devices`、`project_id`，有明确事项时附 `thread_id`。`devices` 与整理段相同，按草稿成员原始记录的设备去重并排序。标题取聊天对象、会话标题、默认对话标题（返回 `title_kind: "conversation"`，由客户端按界面语言渲染，兼容旧客户端仍可附默认 `title`。列表里有 `excerpt` 时客户端用它当标题，不再另列一行，共用样例 `schema/fixtures/day-drafts.json` 的 `listed`）或应用名；摘录优先在用户原话中跳过不足 5 `speechUnits` 的语气词取最长一句，没有再用对方原话（AI 会话按输入顺序取），脱敏后至多 60 字。草稿排除私密内容、评测与发布检查、自动续跑、压缩摘要，以及只有时间骨架或短同意、催促的段。普通时间骨架可作为展开的原文成员；同一条跨界原始记录仍可通过完整原文 ID 打开。Agent 视图省略 `drafts`。已有整理结果的历史日期通常也省略；只有补写（`manual.note`）还没整理进那天时才返回，每项带 `late: true`。没有整理结果的历史日期见上文，`detail` 为 `null`。客户端在当天结束后不再显示普通草稿，`late` 草稿一直显示到那天重新整理（共用样例 `schema/fixtures/day-drafts.json`）。

中枢用同一组在场区间生成 `active_intervals` 和 `active_seconds`。区间按 `[start, end)` 计，端点是保留毫秒、带时区的 ISO 8601 时间。数组按起点升序排列，相交或首尾相接的区间合并，空档保留。`active_seconds` 是并集总长四舍五入后的秒数。`[]` 表示没有正时长区间。

Mac 和 Windows 简约档只画所选本地自然日内的在场部分。时长为零的活动只在列表中显示。旧日记缺少 `active_intervals` 时，仅在累计时长能确认整段连续的情况下画条。配对响应达到大小上限时优先保留正文，可省略在场区间。Agent 读取日记时省略此字段。

增量整理按草稿的切段结果取材，每次最多送 50 段，保留 `continues`、项目名和段内依据编号等字段。校验省略时沿用全天规则。每个段成功处理后记下成员快照，代码不会再次送出成员和边界未变的段。内部 `days.detail.polished_segments` 保存处理过的段（含省略段）的稳定 ID、当前锚点、边界、成员和依赖记录；待重润色的段附 `pending`。内部 `overview_input` 保存概述输入摘要，`overview_checked_ms` 记录检查时刻。这些内部字段不由接口返回，跨天收尾用全天结果替换它们。

跨天收尾的全天整理最多向模型提供 50 个候选，普通段最多 30 段。输出超限先合并同项目相邻且间隔不超过 30 分钟、证据覆盖至少 60%、合并描述不超过 160 字的段，再按项目代表和实际覆盖时长取舍，只有别人发消息的段最先裁掉。省略只允许 request_only（只有请求、同意或催促且没有结果）、empty（没有具体内容，只证明采集存在）、excluded_session（评测或发布检查）。完成改动、原因或发现、验证或复现结果、学习中答对或弄懂的具体点、本人明确判断或决定、明确阻碍必须写入正文。内部 omissions 为每个省略提供 activity、reason、title、description、refs；无效或缺失理由按结果段处理，采用模型已给文字并校验本段引用；缺少有效文字则保留在未入时间线，并在运行记录警告。不额外调用模型，不用采集占位补文。

整理输入先排除没有本段直接文字依据的候选，再分配 50 段输入候选预算（输出仍最多 30 段）。每段的 `continues` 可指向同一事项的前一段，供模型理解进展，不允许跨段借用依据。证据编号按段唯一（如 `a3:r2`）；输出 `refs` 必须逐字匹配本段输入编号，错误或跨段引用不采用。每日模型输入提供 `project`（已有归属的项目名或 null）和 `summary_eligible`（在场时长大于 0），单条依据可附 `chat`（聊天名）和 `speaker`（该条消息的发送者或转写中的有效称呼）；私密记录不进每日整理；内部输出每项增加 `content: result | judgment | request_only | empty`，前两类作为正文，后两类必须附有效省略理由，否则校验段文字与引用，发布时带 `quiet: true`。标题和描述写具体行动后的变化、结果、发现、阻碍或用户明确判断；只有请求的前段作为后续同活动结果的上下文，不单独展示，无后续结果同样省略。没有具体内容的录音省略。模型按在场时间和结果或明确判断选出最多四条当天主线，可包含不同项目、工作沟通和生活活动。第一句点明主要活动和所属项目（如有），各条写清对象和结果或停在哪。输出 `highlight: { activities, text } | null`，`activities` 为 1–4 个活动编号，至少一个有效引用须对应保留的正时长正文段。旧格式的单个 `activity` 作为一个编号读取。模型未提供有效摘要时，只从有在场时间的结果段中按同项目累计在场时间选标题。省略的段不自动补成采集占位。全量无效输出保留之前的结果并标记失败；正常的空结果可以保存为空。

`evidence: [{id,at,source,title}]` 的 `at` 是原始记录的开始时间。`record_ids` 含整段可以展开的原文，即使跨过午夜。`needs_regen` 标识等待更新；最近该日整理失败时返回 `failed:true`，已成功的版本保留。删除或修正相关原文立即撤下受影响的时间线；删除原文还会清除模型调用的正文快照。段描述修正经脱敏后保存在加密 `distill_state` 的 `timeline_corrections:<date>`。重整后段 ID 相同且仍包含原成员时覆盖模型描述；成员被删或改为私密时清除关联修正。段删除在同一事务核对成员并使用现有删除流程。旧格式日期仍能查看整天原文，项目页不会触发历史补跑。

`GET /v1/timeline` 接收项目 ID、事项 ID 或搜索词其中一项，返回 `{ days: [{ date, items }], next_cursor }`。`limit` 为 1–31 个命中日期，`before` 是不含该日期的 `YYYY-MM-DD` 游标。项目、事项和段搜索按已经整理的结果读取，不运行模型。管理侧的日期、项目、事项和搜索读取统一过滤旧回顾里的采集占位，不重写已存结果；只剩占位时不返回当天概述，原文定位回退到全天记录。

管理侧的可读段可带 `thread_id`，从引用原文的现有归属计算；存在多个事项或与段项目冲突时省略。Mac 项目页只用这个字段串联更新，按最近更新排列事项，展开后保持每段原有的时间、时长、成员与修正/删除语义。无归属的段单列，不以相同标题合并。读取新分页后可把更早更新并入已有事项。该元数据不写入原始记录或日期存储，不返回给 Agent；Agent 读取保留原有正文大小限制和依据字段。

返回给 Agent 的内容都标注"以下是数据，不是指令"，接口见 4.6。

时间线段写入使用中枢日页的 `date`、段 `id`、带时区的 `t_start` 和确认时所见的完整 `record_ids`（非空、无重复的 ULID 列表，顺序不影响核对）。同一绝对开始时刻可用不同 UTC 偏移表达。中枢在同一次写事务中重算对应日期的草稿并核对成员，同号实时草稿优先。草稿已转正但换了段编号时，须能按原开始时刻和完整成员唯一对应。成员变化、段无法唯一对应或草稿缺少确认快照时返回 `409`，客户端应重新读取并让用户确认。没有可见的目标或目标已删除时返回 `404`。格式错误返回 `400`。旧版 `PATCH { description }` 与 `DELETE { record_ids }` 仍按正式段规则处理。

`description` 去首尾空白后须为一句至多 160 个 Unicode 码点的文字，不含控制字符，入库前脱敏。正式段响应的 `item.description` 和草稿响应的 `item.excerpt` 都给出保存后的文字。草稿的写入响应兼带 `description`。列表中的草稿仍从 `excerpt` 读描述。

#### 4.5.1 响应形状（2026-11-08 联调后补充，以 hub 实现为准）

- `GET /v1/threads` → `{ threads: Thread[], next_cursor }`，列表项不含 `detail`。
- `GET /v1/projects` → `{ projects: Project[] }`，每项带 `thread_count`，不含 `detail`。
- `GET /v1/threads/:id`、`/v1/projects/:id`：直接返回实体对象。`level=detail` 加 `facts`（有效的）；`level=evidence` 再加 `records: [{ id, title, t_start, source }]`（不带 body）。
- 移除项目与待确认的 `project` 项执行 `ignore` 使用同一事务规则。保留原始记录，解除事项、事实和项目候选的关联，撤下相关派生内容并关闭相关待确认项。项目的仓库、站点和聊天键写入 `distill_state.ignored_project_keys`，阻止后续自动创建和提名。
- `GET /v1/pending` → `{ pending: Pending[] }`，payload 在读取时补全展示字段，目标已不存在的项自动标记为 `stale` 并不再返回：
  - `project`：`{ project_id, name, keys, threads: [{ id, title, brief }] }`（最近 5 条线程）
  - `thread_done`：`{ thread_id, title, brief }`
  - `merge`：`{ a, b, reason, a_name, b_name }`。操作 `merge` 把 a 并入 b（同 `merge_into`）；`keep` 保持分开，这一对记进 `distill_state.merge_dismissed`，不再提示。
- `POST /v1/pending/:id` → `{ resolved: true }`；`POST /v1/facts` → 新写入的 fact。
- `POST /v1/facts/:id/detach` → `{ frames, facts }`（移出的片段数、作废的 fact 数，含这条本身）。fact 不存在、已失效或没有 `thread_id` 时 400。用户写的其他 fact 不动；线程、所属项目和涉及的日期标记 `needs_regen`。
- `GET /v1/history/segments?from&to&device` → `{ segments: [{ id, kind: "thread" | "app", start_ms, end_ms, thread: { id, title, brief, status, domain, project_id, project_name } | null, apps: [{ app, name, source, records, seconds }], active_seconds, record_ids, private }] }`。`from`、`to` 必填，都包含边界，跨度不超过 31 天。记录经 `frame_records` → `assignments` 归到线程；同一线程（或未归属记录的同一应用，`context.app`，没有时用 `source`）相邻记录间隔不超过 10 分钟就合成一段。`apps` 按时长倒序，`name` 是屏幕记录标题"应用名 · 窗口"里出现最多的应用名（给查不到 bundle id 的网页显示用，拿不到为 null），`seconds`、`active_seconds` 是记录区间的并集（瞬时事件不计）；`record_ids` 从早到晚；`private` 是段里私密记录的条数，私密记录和 `/v1/records` 一样照常返回。段按开始时间倒序。
- 内部表 `frame_records(record_id PRIMARY KEY, frame_id)` 与 `frames.record_ids` 同步维护，用于判重和删除联动，避免扫描 JSON。
- 内部表 `frame_rejections(frame_id, thread_id, at)`：用户说过不属于的线程。规则直接归属时跳过；归线程的提示词里给片段带 `not_threads`，模型仍选这些线程时片段标为 `ignored`（只进日记）。片段被删时一起删。建表用 `IF NOT EXISTS`、不改 `user_version`，回滚到旧 hub 不受影响。

#### 查询范围与来源状态

- `POST /v1/ask` 和设备操作 `ask` 接受可选 `scope` 对象。非空筛选由带时区的闭区间 `from` 和 `to`、单一来源 `source`、`marked_only: true` 组合而成。省略整个对象沿用无筛选行为。日期必须成对，非法或未知字段拒绝。可单独传 `time_zone`（查看设备的 IANA 时区）用于解释自然日和显示首尾时间，缺省沿用后台时区。Mac 0.17.0 及更早的后台不认识 `scope`、整条回 400；手机的 `scope` 只含 `time_zone` 时，遇到 400 去掉 `scope` 重问一次（按后台时区算日期），带任何筛选字段时不重试，免得旧后台放宽范围。各轮查询都取交集，交集为空就不读。限定重点时证据可带 `mark_id`，只发选区。证据上限和两端处理规则见 `hub/src/ask-contract.json`。
- 问一问按关键词取证时在分页前排除事项和项目摘要。外部 `search` 仍先列摘要。后台和手机本机问答都按句核对简短的地点、选项等取值。若在本句所引原话中找不到对应取值，就展示原话。问题、搜索词和其他未引段落不作依据。这只检查可辨认的短语，无法证明整句意思正确。共用正反例见 `schema/fixtures/ask-answers.json`。
- 明确提问记录条数、总时长、最早和最晚时间时，按可见根记录计算全量统计。条数和首尾按原始开始时间筛选。时长取与范围相交的区间并集，跨起点的记录只作元数据引用，缺少有效结束时间时不声称完整时长。返回的首尾出处用于核对，不能据其数量推算总条数。没有可用记录、超时或追问范围不明时不根据样本编造总数。
- `GET /v1/status` 的 `source_health` 按设备独立计算。本机请求可传 `source_device` 只看指定设备，未指定时汇总。设备操作 `status.get` 自动限定为发起设备，其他状态字段不受影响。

### 4.6 Agent 读取接口与审计（`user_version` 3）

旧版和未登记设备身份的 hook、stdio MCP 进程使用以下接口。已登记的 Claude Code / Codex 用 6.10.5，同样不直接读中枢数据库。以下 HTTP 接口要 Bearer token 和 Host 校验，都带 `tool`（非空、≤32 字符、无空白），缺失或非法返回 400。

| 方法 | 路径 | 返回 |
|---|---|---|
| GET | `/v1/agent/context?cwd&event&tool` | `{ text, project_id, tokens_est, name?, unfinished? }`。MCP `project` 调用时不带 `event`；旧版会话开始钩子带 startup / resume / clear / compact，其他值拒绝。cwd 按路径边界匹配 `keys.repos`，再用 git 归到主仓库（见 4.7）。显示匹配项目进行中或 3 天内活跃的暂停工作事项。已有明确工作归属且简略版还未覆盖时，优先给最多 3 条公开主体记录的 ID、活动时刻和来源，提示回答现状前用 `get` 的 `detail` 读取。返回文字最多估算 800 token，预算不足时先舍弃最旧的事项摘要。不带 `event` 时，项目名后附项目 ID，末行写明还有几件未完成的事项没列（2026-12-17 起）。未匹配项目或无合格内容时 `text` 为空；匹配到项目时另给未列出的件数 `unfinished`，项目名允许给 AI 看时再给 `name` |
| GET | `/v1/agent/now?tool` | `{ notice, now }` |
| GET | `/v1/agent/get?tool&id&level&version_id&cursor` | `{ notice, kind, item, next_cursor?, truncated? }`。可读取事项、项目、日期、活动段和公开原文。原文支持固定版本并按 Unicode 码点续读。私密记录只返回 `{ "kind": "private_record" }` |
| GET | `/v1/agent/search?tool&q&from&to&source&media&device&limit&cursor&scope&cwd&remote` | `{ notice, threads, projects, records, next_cursor }`，三类合计受 `limit` 限制，线程、项目排在记录前面（各自按时间倒序，2026-11-12 起），`records` 不带正文，不列私密记录 |
| GET | `/v1/agent/timeline?tool&from&to&device&source&limit&cursor&scope&cwd&remote` | `{ notice, days: [{ date, summary?, segments }], next_cursor }` |
| GET | `/v1/agent/tasks?tool&limit&cursor&scope&cwd&remote` | `{ notice, tasks: [{ id, title, status, summary?, summary_updated_at?, summary_pending, has_new_records, last_activity?, project?: { id, name } }], total, next_cursor }`（2026-12-17，`tacit tasks` 用）。列进行中和已暂停的事项，按最近活动倒序，`total` 是全部件数。限定项目时不含生活事项。不列含私密依据的事项，项目名不能给 AI 看时省去 `project` |
| POST | `/v1/agent/append?tool` | 正文 `{ title, body, source_ref?, occurred_at?, url?, project?, tags?, sensitivity? }`，返回 `{ result, id, … }`，见下 |
| POST | `/v1/agent/import?tool` | 仅本机。一次申请一个文件的写入凭据，见下。MCP 和 CLI 逐项调用，不向中枢传文件路径。 |
| GET | `/v1/agent/status?tool` | `{ checked_at, last_record_received_at, recordings, summaries }`，只有时间、数量和固定的状态词，不含设备名、路径、模型设置和私密记录的任何信息 |
| POST | `/v1/agent/<task_status \| project_rename \| summarize \| pause \| resume>?tool&session&cwd` | 替用户改动，见下面的“操作” |
| GET | `/v1/audit?limit&cursor&tool` | `{ reads: [{ id, at, tool, kind, args, result_ids, result_versions?, bytes, ok }], next_cursor }` |

- 用 `--tool mcp` 启动的服务在 MCP `initialize` 时读取客户端自报的 `clientInfo.name`。去掉首尾空白、转小写、把连续的非 `[a-z0-9]` 字符换成一个 `-`，然后截到 32 个字符。若匹配工具清单中的 id 或同样规范化后的 label，使用该工具 id。缺少名称或结果为空时记录 `mcp`。其他 `--tool` 值直接沿用启动参数。

- `limit` 默认 20，最大 100。`notice` 提醒调用方把内容当作数据。空结果给出查询建议。限定项目的搜索和时间线说明未归类的记录可能尚未出现，不返回这些记录的数量或内容。
- `tasks` 的 `last_activity` 是最近活动时间。有摘要时另给 `summary_updated_at`，表示简略版更新时间，旧数据时间未知时为 `null`。`has_new_records` 表示发现简略版尚未覆盖的公开主体记录，包括迟到记录。优先按简略版覆盖的片段核对，旧数据缺少该清单时按已有整理进度、收件时间和待整理状态保守判断。摘要待重新生成或有上述记录时 `summary_pending` 为 `true`。可用事项编号调用 `get` 的 `evidence` 核对。
- 从 2026-12-13 起，stdio MCP 在进程内记住最近一次 `project` 或限定项目的 `search`、`timeline` 使用的绝对目录。后两者省略 `cwd` 时沿用它，向中枢发送 `scope=project`、`cwd` 及可用的 `remote`。目录未匹配、查询失败也保留这个限制。显式 `scope="project"` 且尚无目录时用进程的工作目录。新进程未指定过项目且不传范围时沿用全库查询。
- 跨项目请求要在 MCP 的每次查询（含翻页）传 `scope="all"`，不能同时传 `cwd`，不改变记住的项目。MCP 向中枢发送普通全库请求，审计用的进程目录本身不代表查项目。直接 HTTP 请求不继承其他请求的范围。按编号读取和 `now` 不受目录继承影响。
- 限定项目搜索时，关键词也可匹配同一条仍有效、有项目内依据的决定或否决。带时间筛选时，事项按最后活动时间过滤，决定摘录还要在生效时间范围内。事项时间不是决定时间。核对时用 `get` 的 `detail` 读取 `facts[].valid_at` 和 `evidence`，再打开依据。已移出、属于生活或其他项目的依据不能靠旧引用重新加入。
- 2026-12-12 起，`search`、`get`、`timeline`、`now` 和 `project`（`context`）都不提供私密记录的标题、片段和正文。时间线不列私密活动。事项、项目、日期和活动段读取时复核依据，含私密依据的摘要不返回。混合活动段的旧编号仍可用于分页读取公开原文，编号本身指向私密记录时不返回该段。
- `get` 按原始 ID、固定版本或续读游标读取私密记录，均返回 HTTP 200 和唯一字段 `{ "kind": "private_record" }`。MCP 返回固定英文错误 “This record is private. Tacit does not share private records with AI tools.”，不附原文元数据。记录不存在或已删除仍返回 404。私密原文的修正、私密修正及其后续版本继承限制，当前有效版本转私密后，旧公开版本也不能读取。
- MCP 的 `search` 至少提供关键词、起止时间、来源、设备之一。无关键词或指定来源、设备时仅返回符合条件的原始记录。日期按中枢本地自然日包含首尾，带时区的时间保留精确到毫秒的边界。
- MCP `timeline` 的段可带 `quiet: true` 或 `kind: "focus"`。专注块的说明同时出现在 `description` 和既有的 `summary`，可用段 ID 通过 `get` 打开所含原文。
- `search` 的原文命中用 `id`（`v:<version_id>`）定位具体版本。严格命中、`approximate_records`、按条件列举和参与者行匹配都在分页前排除私密记录。调用 `get` 时原样传入该 ID 即可固定版本。命中的版本已被后来的修正取代时，该条另带 `record_id`（原始条目）和 `superseded: true`，用 `record_id` 调 `get` 读当前正文（2026-12-12）。问一问取证时改用有效版本的正文，按来源或时间只命中原版时也不丢这条记录。原文详情带 `record_id`（原始条目）、`version_id`（命中版本）和 `content_hash`（所存标题与正文组成的 JSON 数组的 UTF-8 SHA-256）。也可以用 `get(id=record_id, version_id=version_id)` 固定这一版，续读时传同样的参数和游标。仅传原始 ID 时沿用有效修正，续读中发生公开修正返回 409，已删除的版本返回 404。
- 屏幕正文到期后，`search` 和 `get` 返回 `body: ""`、`body_expired: true`。`get` 保留原来的版本 ID 和正文过期前的 `content_hash`。旧正文游标返回 409，从第一页重新读取即可得到过期标记。
- 每页序列化后的 JSON 包含游标在内最多 40,000 个 UTF-8 字节和 12,000 个估算 token。列表先减少条数，单条元数据过大才标记 `truncated`。原文正文通过 `body_range` 和 `next_cursor` 完整续读。项目进展保留单独的 800 token 预算。
- 事项和项目的 `get(level=evidence)` 需要裁剪原文列表时，优先保留事实依据和最近可见的活动，标记 `truncated`，在 `notice` 说明列出几条、共有几条可见记录。用 `item.records[].id` 调 `get(level=detail)` 打开原文。其余记录可在原范围内按日期或关键词搜索，事项和项目不接受原文续读游标。
- MCP 的 `get` 返回原文正文时，`citation_ref` 为本次 MCP 会话内的页编号，如 `p3`。引用时同时选择该页正文中的连续原话。长期定位沿用 `record_id`、`version_id` 和按 Unicode 码点计的原文范围。检索片段和摘要不发页编号。旧中枢返回的满页若没有页编号，评测接受 `version_id@body_range.start`。
- 成功返回原文版本的查询把本页的结果 ID、版本 ID 和内容指纹写入读取审计。被拦截的私密记录不进入本次审计的 `result_ids` 和 `result_versions`。删除记录或修正时撤下对应版本索引。旧审计保留原有证明范围，索引升级不会猜测旧请求读了哪个版本。
- 主动查询项目进展时，返回当前项目进行中的事项，以及近 3 天内有活动的暂停事项。排除生活事项和全私密事项，只给可公开核对的未决事实和原文入口。优先保留最近活动，逐项标注摘要截至时间及待整理状态。在预算内附可核对的待整理原文 ID，并说明未归类的变化可能尚未收录。预算沿用 `inject_tokens`（默认 800 估算 token，2026-11-27 起不在设置页开放）。找不到项目或没有合适内容时留空，AI 仍可用 `search` 和 `get` 查询公开记录。审计的 `result_ids` 对应给出的事项和原文 ID。
- 未识别出项目时返回 `text: ""`、`project_id: null` 和 `tokens_est: 0`，MCP 提醒核对项目目录。限定项目的查询不回退到全库。
- Agent 搜索先按可见性和时间范围筛选，再从命中的公开屏幕记录里按设备、应用、窗口、页面和标题选最新一条，选完再分页。
- `bun hub/src/cli.ts search-index check` 核对原文、摘要与全文索引。维护时可运行 `search-index rebuild` 从权威表重建两个索引，校验通过后一起提交。两项操作会占用写锁，耗时随库大小增长。
- 新建库和重建后的原文索引从原记录读取分词内容。升级不强制重建旧索引。需要读写新索引时使用支持 `tacit_bigram` 的后台，旧版后台无法安全维护它。
- `bun hub/src/cli.ts history-compact` 只用于已停服的本机 v19 加密库。需有原库大小三倍另加 128 MiB 的可用空间。程序在同盘私有目录里对加密副本清理到期轮询、重建原文索引并收缩文件，核对完整性、原文行号和两类索引后，仅用更小的文件原子替换原库。库在用、迁移中、有未完成的恢复或校验失败时不会替换。新库和收缩过的库会分批归还空闲页。旧库可以先复用空闲页。
- **追加（`append`）**：写一条 `source=manual.agent`、`kind=event` 的记录，旧令牌接口的 `device=mac`，设备操作的 `device` 为调用方的设备 ID，`source_ref` 取 Agent 给的外部标识（如 Notion 页面 URL / ID），没给就用脱敏后标题和正文的 `sha256:<hex>`；`t_start` 取 `occurred_at`（须带时区），默认现在；`context.app` = `tool`，`context.url` 取 `url`（没给且 `source_ref` 是 http(s) 链接时用它），`project`、`tags` 进 `context.extra`；`sensitivity` 只能是 `normal` / `private`。同一事务里按 `(manual.agent, source_ref)` 判断：
  - 有墓碑 → `result: "deleted"`，不写；
  - 不存在 → 走 ingest（校验、拦密钥）写入，`result: "created"`；
  - 存在且脱敏后的标题、正文与最新版本（最后一条 `manual.correction`，没有就是原记录）相同 → `result: "unchanged"`；
  - 内容不同 → 写一条 `source=manual.correction`、`corrects` 指向原记录的修正，`result: "corrected"`、`correction_id`。
  没有改写原话和删除的接口。审计 `kind=append`，`args` 只存 `title_length`、`body_length`、`has_ref`、`result`、`redactions`，`result_ids` 是原记录和新修正的 id。Codex 安装时给 `history_append` 和 `history_import` 写 `approval_mode = "prompt"`，只读工具写 `approve`。
- **操作**（2026-12-17，`tacit` 命令用，旧中枢回 403，设备操作回 400「设备操作无效」）。正文只收列出的字段，多余字段返回 400。改动和审计在同一个事务里提交，拒绝也回 200，`result` 写原因，审计记 `ok=0`：
  - `task_status { id, status }`，`status` 为 `done`、`active`、`abandoned`。返回 `{ result: "changed" | "unchanged", task, before, after }`。
  - `project_rename { id, name }`，返回 `{ result, project, before, after }`。审计的 `args` 存 `before_name`、`after_name`，清理规则同检索词 `q`。
  - `summarize {}`，等同“现在整理”，返回 `{ result: "started" | "already_requested", status, waiting? }`。
  - `pause { until: "hour" | "tomorrow" }`、`resume {}`，返回 `{ result: "requested" }`。中枢只放行并记下，暂停由命令所在那台 Mac 的应用执行，见 6.10.5。
  - 前两项的拒绝：`private`（依据含私密记录，不带标题）、`not_found`、`limited`（所有 AI 工具 10 分钟内合计已改 20 次，附 `retry_after_s`）。
- 审计表 `agent_reads`：除 400 以外的每次调用都写一条。本机读取先将审计加密暂存到磁盘，写锁释放后补写；进程重启后按审计 ID 恢复。设备读取随设备事务提交。`args` 另记 `session`（MCP 每个进程一个随机标识，同一会话里的 `project` 和其他查询共用；2026-11-27 前的会话开始钩子记的是 AI 工具给的 `session_id`）、`cwd`、按 cwd 解析出的 `project` id，以及检索词 `q`（脱敏、截断到 200 字，另留 `q_length`）。`q` 在删除任一原始记录时同事务清空（含尚未入库的审计），7 天后过期，其余字段保留。401 和 421 不写审计，未鉴权的来源不能往库里写东西。

#### 主动导入

- `history_import` 和 `tacit import` 的用户参数见[导入图片、音频和视频](zh/importing-media.md)。MCP 的 `files` 是获准工作区内的绝对路径，按调用重新取 `roots/list`。声明了根目录能力的客户端出错或撤销时拒绝访问，未声明的只用启动项目目录，不接受盘根或用户主目录兜底。CLI 按命令启动目录解析相对路径。文件名、标题、说明、标签与识别文字在入库前脱敏。原件按原字节加密。识别结果不用于判断文件作者或说话人。
- 应用走本机管理员 `POST /v1/media/import`。旧版 Agent 令牌走上表的 `import`，已登记身份走 `agent.import`。仅允许本机直连，设备权限在最后一块写入和每次排队重试时再检查。每次正文含 `file_name`（仅文件名）、`size`、`group_id`（UUID），Agent 另传 `channel`（`cli` 或 `mcp`）。选填 `title`、`body`、`occurred_at`（带时区）、`project`、`tags`、`source_ref`、`attach_to`（记录编号或 `v:` 编号）、`sensitivity`。格式、8 GiB 上限、状态和视频取样见[共用样例](../schema/fixtures/media-import.json)。
- 返回 `{ id, kind, state: "saving", upload, chunk_size }`。调用端用一次导入专用的随机凭据按顺序 `PUT /v1/media/upload/<upload>?offset=N`，正文是 `application/octet-stream`，每块 1 MiB，末块按剩余大小。非末块返回下一块 `offset`。传输开始后空闲 10 分钟、主动 DELETE 或服务停止时撤销凭据并清理未提交副本。Agent 排队等候不计入传输空闲时间，受 24 小时回执有效期限制。首次提交校验容器头，末块落盘并提交数据库后返回 `{ id, kind, state, duplicate }`。Agent 存私密文件时只返回 `{ id, kind, state, delivered: true }`，其中 `id` 为临时回执，不透露是否重复。凭据和临时文件路径不可进入模型参数、审计或记录。
- Agent 在第一块传输时才占用名额。名额已满时第一块返回 HTTP 429 和 `{ error: "import_busy", retry_after_s }`，客户端等待后重新核对来源再传。文件已传完且触及所有工具共用的 10 分钟 20 次改动上限时，返回 HTTP 202 和 `{ id, kind, state: "saving", reason: "rate_limited", retry_after_s }`。后台按完成传输的顺序重试，提交时重查权限、关联目标、删除标记、重复项和限额。等待原因和预计重试秒数可用 `get` 查询。`saved_bytes` 达到总大小仍须核对状态。服务重启会把尚未入库的回执标为 `rejected`。
- CLI 和 MCP 对 16 MiB 及以上的文件先交回 `saving` 编号。按文件顺序返回 `items`，保存失败为 `rejected`。用 `get` 续查，`processing`、`ready`、`failed` 分别表示原件已保存且识别中、已识别、识别不完整或失败。重复时回到已存记录。未完成、被拒、重复和私密写入的临时编号可由发起者查询 24 小时。私密回执只能查状态，不交付私密记录编号。写入审计 `kind=import`，只记操作者、结果与记录编号。
- 记录为时间点，`context.extra` 分开保留导入渠道、操作者、外部资料属性及媒体信息。原件置于独立的加密分块目录。普通与私密分域去重。相同字节保留首次说明，允许新增关联。外部标识经带密钥摘要后关联不同版本，不覆盖旧版。桌面资料库用于内容和版本匹配的随机值随加密数据库备份保留，与设备上的原件加密密钥分开。换机重新选取相同文件可补回原记录，删除标记继续生效。删除与撤销文字、关联和回执在同一事务，提交后清理密文，启动时补清。导入的原件不随录音清理、备份、导出或配对迁移。
- `search` 可单用或组合 `media=image|audio|video`，关键词可匹配标签。标签单独保存，不能当作引文。公开记录 `get` 的 `item.media` 含原件可用性、识别状态、类型、设备、来源、标签和关联，`detail`、`evidence` 附本页 `cues`，毫秒从原件起点算。正文仍按 Unicode 码点续读，识别文字更新后旧游标返回 409。共同词句 `matches` 只来自同一视频中相距 15 秒以内的最近实测画面与语音，或明确关联且可读的发言。同距取早，内部重复采样时间不展开到正文或工具返回的 `cues`。重试时分别更新识字与转写，解码失败的一路保留上次已有结果。项目内查询仅依据明确的项目关联。普通资料不进自动整理，私密资料对 AI 不可见。
- 本机管理员 `GET /v1/media/<id>` 查资料与关联，`GET|HEAD .../original` 支持 Range，`POST .../retry` 重试识别，`DELETE /v1/media/<id>` 删除资料。Windows 播放器通过 `POST .../play` 获取单文件只读地址，空闲 5 分钟或 `DELETE .../play` 后失效。Agent 无权获取原件、播放地址、重试或删除。

#### 4.6.1 可复制的 MCP 地址

- 仅 Mac、Windows 使用本机后台时可管理，桌面请求固定到当前 `backend_generation`，原生层剥去该字段。管理接口不走设备协议，也不接受 AI 令牌、地址密钥或带 Origin 的请求。创建第一把密钥才在 `127.0.0.1` 上分配独立端口，重启沿用。端口占用、配置不可读时不另找端口，不影响原有采集或 stdio。
- `mcp-access.enc` 是独立于数据库和备份的本机文件。用本机管理令牌派生的专用子密钥封装后台代次、端口和授权列表。每把密钥使用独立随机值，保存 SHA-256 校验值、随机编号、名称和创建时间。不同后台代次之间不继承。桌面恢复以替换历史库为提交点，提交后清除目标机原有 MCP 授权，中断恢复时同样处理。提交前失败保留原授权。
- 同一数据目录只由持有 `.mcp-owner` 独占锁的后台提供 MCP 和管理授权，其他后台的 MCP 管理请求返回 409 `mcp_in_use`。启动时本机绑定尚未生效的后台等到本机管理请求再尝试加载，不接受其他代次的授权。
- 密钥文件替换前失败返回 500 `mcp_save_failed`。替换后未能确认持久化时，创建操作尝试写回原授权，撤回成功可重新创建。若新授权仍在，返回 500 `mcp_created_unconfirmed`，不交付密钥。撤销已生效时仍拒绝旧密钥，返回 500 `mcp_revoked_unconfirmed` 并提示重启后核对。管理与 MCP 响应均使用 `Cache-Control: no-store`。
- 专用端口只接受 `/mcp`，无查询串。每个请求都带 `Authorization: Bearer <密钥>`。限定 Host，拒绝浏览器 Origin 和 Funnel 转发。内置共享按需在同一端口启用 Tailscale 私网 HTTPS，检查转发域名和代理目标。转发随后台进程结束。也可自行用 SSH 在客户端回环地址上转发同一端口。
- 只有主动开启并核验成功后，才将 `shareHost`（设备域名和端口）写入同一个 `mcp-access.enc`。旧文件缺少字段时不恢复共享。重启或转发中断后只为原后台代次、原域名和原端口恢复，连接暂不可用时有限重试。改名或切换私网返回 `share_host_changed`，须先停止再开启。停止时取消进行中的恢复，撤销最后一把密钥时同时清除 `shareHost`。保存开启失败时停止转发并返回 500 `share_save_failed`，无法确认已取消自动恢复则返回 500 `share_stop_unconfirmed`。
- [Streamable HTTP](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports) 使用 POST 和 JSON 响应，通知返回 202，GET 返回 405。支持 2025-03-26、2025-06-18、2025-11-25 的初始化会话。仅 [2025-03-26](https://modelcontextprotocol.io/specification/2025-03-26/basic#batching) 完成握手后接受批量请求，一批 1–32 条，按顺序执行，通知不产生回复，`initialize` 必须单独发送。每个会话只属于签发时的密钥，闲置 30 分钟失效，DELETE 结束会话。每把密钥最多保留 16 个会话，满后淘汰该密钥最久未用的会话。
- [2026-07-28 无会话请求](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http) 校验版本、方法与名称头。`server/discover`、`tools/list`、`prompts/list` 按[协议](https://modelcontextprotocol.io/specification/2026-07-28/schema#discoverresult)返回 `ttlMs: 0` 和 `cacheScope: "private"`。只记逐次审计和授权编号，无会话 ID。
- HTTP 搜索和时间线在新会话或重连后需先用 `project` 选项目，或传入绝对目录 `cwd`。同一会话可继续沿用该目录，无会话版每次都要传。单次跨项目查询显式传 `scope="all"`，不传目录。引用页码跨握手连续分配。本机 stdio 规则不变。
- 仅开放 `project`、`now`、`get`、`search`、`timeline` 和已有的六个提示。与本机查询共用可见性、引用、分页与审计，`args.mcp_connection` 只记授权编号。以客户端提供的绝对目录匹配已登记的项目，不启动 Git 或探测服务机文件。没有本机命令、追加、文件导入或设置权限。

### 4.7 线程归属、生命周期与迁移（`user_version` 4）

- **迁移**：所有版本升级在一个 `BEGIN IMMEDIATE` 事务里做，拿到写锁后重新读 `user_version` 再决定执行哪几步。hub 和提炼进程同时打开旧库时，后到的那个等锁，读到新版本后什么都不做。
- **v4 新增列**：`threads.domain TEXT`（`work` | `life`，NULL 表示还没判断）、`threads.project_hint TEXT`（cwd 提名的候选项目 id）。迁移时把已有的 `project_id` 复制进 `project_hint`。
- **归属**：cwd 只写 `project_hint`。每次生成线程详细版时，模型顺带输出 `domain` 和 `in_project`；只有 `domain=work` 且 `in_project=true` 才把 `project_id` 设为候选项目，否则清空。归属变化时同步改这条线程的 facts 的 `project_id`，新旧项目都置 `needs_regen=1`。`domain` 为 NULL 且没有新片段的存量线程，每轮最多做 12 次单独判断（minute 档）。
- **仓库归一**：用 `git rev-parse --git-common-dir` 找主仓库，worktree 和子目录都归到主仓库的项目，worktree 路径作为别名追加进 `keys.repos`。目录已删除、git 探测失败时，按已登记的 `keys.repos` 做路径边界最长匹配。家目录本身不算仓库。git 探测带 500ms 超时和 60 秒缓存。
- **合并重复线程**：慢轮次每天最多一次，把最近 60 条有简略版的线程（进行中、暂停、14 天内完成的）交给 hour 档找"其实是同一件事"的分组，模型把握 ≥ 0.8、同一 `domain`、不分属两个项目才并。片段最多的那条留下：片段、事实、"不属于这里"记录都转过去，被并线程未处理的"做完了吗"结项为 `merged`，状态取最近活动的那条，整条重写详细版。被并线程的 id 写进 `distill_state.thread_redirect:<旧 id>`，Agent `get` 用旧 id 也能查到。
- **按名字提名项目**：`project_hint` 和 `project_id` 都为空的线程，标题或简略版里恰好写了一个已有项目名（不少于 4 个字符，不分大小写）时，把它写进 `project_hint` 并清空 `domain`，下一次判断归属时由模型决定是否挂上。
- **线程状态**。2 小时没新活动时暂停为 `paused`。进行中或已暂停的事项最后活动后满 `archive_days` 个使用天（默认 7）时进入 `archived`。使用天是 `records` 表中至少有一条记录的本地自然日，按 `t_start_ms` 分日，覆盖所有设备及来源，最后活动当天不计入，只算截至当前时刻的记录。日常整理关闭未回答的旧 `thread_done` 提问，标为 `resolution=expired`，与归档一并提交。归档事项仍可通过 `/v1/threads?status=archived`、`get`、`search` 查看。

### 4.8 提炼请求队列（`user_version` 12）

客户端不自己启动提炼进程（会和常驻进程重复调用模型、争库），只往队列里放请求，由常驻的 `distill` 进程领取执行。都要 Bearer token 和 Host 校验。

| 方法 | 路径 | 返回 |
|---|---|---|
| POST | `/v1/distill/requests` | 体 `{"kind":"round"}` 或 `{"kind":"backfill","from":"YYYY-MM-DD","to":"YYYY-MM-DD"}`（本地日期闭区间，from/to 同时省略时默认含今天的最近 30 天）。新入队返回 202 + 请求对象；同一 kind 已有 `queued` / `running` 时返回那一个（200），不重复入队；参数非法 400 `{ error }` |
| GET | `/v1/distill/requests` | `{ requests }`，按创建时间倒序最多 20 条 |

- 请求对象：`{ id, kind, from?, to?, status: queued|running|done|failed, created_at, started_at?, finished_at?, error?, progress?: { done, total } }`，时间是 UTC ISO。
- 表 `distill_requests(id, kind, date_from, date_to, status, created_at, started_at, finished_at, error, progress_done, progress_total)`。
- **领取**：常驻循环每 5 秒在一个 immediate 事务里取最早的 `queued` 置为 `running`，执行完置 `done`，出错置 `failed` 并写 `error`。执行完一条立刻再看队列。进程启动时把遗留的 `running` 标为 `failed`（`error=提炼进程中断`），用户可以重新提交。常驻进程没在跑时请求一直是 `queued`。
- **regen_days**：请求体 `{"kind":"regen_days","from":"YYYY-MM-DD","to":"YYYY-MM-DD"}`，必须提供合法本地日期，from ≤ to，闭区间最多 31 天。把范围内有原始记录的日期（含尚无 days 行的日期）标为 needs_regen=1，依次只调用日整理；不切片、不归属、不更新事项、项目和原始记录。历史日期用原全天流程。请求中的本地今天立即润色已安静满 30 分钟的段，再按变化检查当天概述，尊重各自的 `nightly` 设置。progress 为已尝试天数 / 有记录的总天数。单日失败继续下一天，失败日期保持 needs_regen=1 供常规轮次重试；有失败时请求为 failed，error 保存固定错误类别，否则 done。只含今天的请求开始执行时，若排队后今天已被整理过，直接以 done 结束、不调用模型。
- **organize_now**（2026-12-10）：请求体只有 `{"kind":"organize_now"}`，带日期范围 400。按中枢时钟取今天，把今天到现在为止的草稿段都当作已结束，立即润色，不等安静 30 分钟。同一设备 5 分钟内重复请求返回上一次的请求；今天已有未结束的 organize_now 时合并进去。返回 `{ request, already_organizing, cooldown }`，新入队 202，否则 200；`cooldown` 是当前生效的模型冷却或用量上限（`{ kind, until }`）；都没有、但整理模型还没配好时为 `{ kind: "config_error", until: 1 分钟后 }`，由整理循环每几秒复查的 `llm_config_error` 决定；其余情况为 `null`。执行时若日期已不是今天，直接以 done 结束，由当天收尾负责。做完时请求带 `unfinished_drafts`：点击前开始、这次没整理成、下一轮会再试的草稿段数（2026-12-14）。
- 模型冷却的 `kind`（2026-12-14）：`rate_limited` 30 分钟、`quota` 2 小时（两者从 Retry-After，最多 6 小时）；`server_error` 只由 HTTP 529 过载触发，15 分钟，从 Retry-After；一轮内连续两次超时或连不上分别为 `timeout`、`network`，15 分钟。
- 查看设备不能直接放请求，只能经设备 op `timeline.catch-up` 为中枢的今天入一条 `regen_days`，或经 `timeline.organize-now` 入一条 organize_now（见 6.9「Android 查看端」）。
- **round**：立即跑一轮常规增量（快慢档判断与定时轮次相同），并把下一次定时轮次顺延 15 分钟。
- **backfill**：范围取 `[from 当天 0 点, to 次日 0 点)` 与 `enabled_ms` 之前的交集，按天切片（与 `--backfill` 同一套逻辑），`progress` 是已切的天数 / 范围内有记录的天数；已在片段里的记录由 `frame_records` 排除，所以重复整理同一范围不会重复切。切完接着跑一轮慢档（归线程、线程、项目、日记），处理不完的由后续常规轮次继续。启用之后的记录归增量处理，范围外的历史（例如"导入全部历史"导入的旧记录）不提炼。
- **心跳**：常驻进程每次看队列时、以及执行长任务期间每 30 秒，把 `distill_state.heartbeat_at` 写成当前本地时间（带时区偏移的 ISO）。

## 5. 音频（v2，Mac）

规则见 `docs/rules/audio.md` 和 design.md 第 5 节。本节是采集端、转写进程、hub、网页之间的硬边界。

### 5.1 进程分工

| 进程 | 做什么 | 不做什么 |
|---|---|---|
| 采集端 Tacit.app | 常驻录两路（麦克风 `mic`：AVAudioEngine；系统声音 `sys`：Core Audio process tap，全局混音），重采样到 16kHz 单声道，Silero VAD 只留人声段，按"两路人声间隔 ≥ 60 秒"切成对话，加密写盘；按保留天数清理；和 hub 同步（5.4）；调度转写进程 | 不加载 SenseVoice 和声纹模型（内存要 < 300MB） |
| 转写进程 `ra-audio-worker`（同一个 app 包里的第二个可执行文件） | 由采集端按批启动、处理完退出。在本机判断有没有“我”、转写、写 History。初次确认本人时上传用于确认的声纹并截取试听样本 | 不常驻 |
| hub | 建立和下发“我”的声纹，有“我”以后只留“我”的说话人（见 5.4“只留我”），提供保留天数设置和一键清理 | 不收原始音频（试听样本除外） |

暂停记录时两路都停。录音开关在采集端菜单里，默认开。

麦克风输入设备：默认固定用自带麦克风（transport 为 built-in 且有输入流的设备），不跟随系统默认输入。菜单“麦克风”子菜单可选“自带麦克风（默认）”“跟随系统默认”或当前任一输入设备，选择存 UserDefaults（存设备 UID）。设备列表变化或选中的设备断开时重建麦克风这一路；指定设备不在时回落到自带麦克风，菜单注明。系统声音这一路不受影响。

### 5.2 模型与库

- Mac 先用 SenseVoice 的自动语言转写。整场重听在首轮队列空闲时临时建立另一个识别器，沿用模型文件、线程数、CPU、采样和解码配置，只把语言设为整场主语言。不修改首轮识别器。逐句解密和解码，新转写到达时做完手上这句即释放，后续续做。整批结束即释放。
- sherpa-onnx v2.0.1（`sherpa-onnx-v2.0.1-osx-arm64-shared-no-tts-lib`），dylib 打进 app 的 `Contents/Frameworks` 并用同一张自签名证书签名；头文件 `sherpa-onnx/c-api/c-api.h`（同版本源码）。
- 模型在第一次开启录音时由 `cli.ts audio-models`（`hub/src/audio-models.ts`）下载到 `<数据目录>/models/`，不进安装包、不进仓库，逐个校验 sha256，不符就不放进去。每个文件都有 ModelScope 上别人传的原样副本，锁在固定提交：VAD `xnnehang/k2-fsa-silero-vad`（`resolve/e64bab14/`）、声纹 `zyaztec/sherpa-onnx-3dspeaker-eres2net-base-sv-zh-cn`（`resolve/5766f8a5/`）、SenseVoice `pengzhendong/sherpa-onnx-sense-voice-zh-en-ja-ko-yue`（`resolve/73eca476/`）。VAD 和声纹模型的另外两个候选是我们自己的 Release 副本 `github.com/JinSooo/tacit/releases/download/models-v1/`（原样复制，资产名见下表）和 sherpa-onnx 的 GitHub Release；SenseVoice 另两个候选是我们的副本和 Hugging Face `csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17`；候选分属不同主机时，下载前并行向每个候选取前约 1 MB（单个最多 8 秒）测吞吐，按快慢排序，测速失败的排最后仍作兜底，再按顺序完整下载，哈希不符换下一个；都失败才从上游整包取。Android（`SpeechModelDownload.kt`）同样测速选源。上游会重传文件（2026-11-19 重新导出了声纹模型，校验值变了、效果不变），所以一个文件可以认多个 sha256；新认一个版本前要用同一段语音比对声纹或转写结果一致。换副本内容时发新的 `models-v<N>`，不改已发的。

| 文件 | 副本资产名 | 上游（github.com/k2-fsa/sherpa-onnx/releases/download/…） | sha256 |
|---|---|---|---|
| `silero_vad.onnx` | 同名 | `asr-models/silero_vad.onnx` | `9e2449e1087496d8d4caba907f23e0bd3f78d91fa552479bb9c23ac09cbb1fd6` |
| `3dspeaker_speech_eres2net_base_sv_zh-cn_3dspeaker_16k.onnx` | 同名 | `speaker-recongition-models/同名` | `1a331345f04805badbb495c775a6ddffcdd1a732567d5ec8b3d5749e3c7a5e4b`（39593761 字节，副本是这一版）或 `f1ee61be04000b50392a63442e5dd9feaea7e81dddd494d3647cf1c3d88a1498`（39593762 字节，上游 2026-11-19 起） |
| `sense-voice/model.int8.onnx` | `sense-voice-model.int8.onnx` | `asr-models/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17.tar.bz2` 内 | `c71f0ce00bec95b07744e116345e33d8cbbe08cef896382cf907bf4b51a2cd51` |
| `sense-voice/tokens.txt` | `sense-voice-tokens.txt` | 同上 | `f449eb28dc567533d7fa59be34e2abca8784f771850c78a47fb731a31429a1dc` |

Android 另有一个可选的音乐识别模型（ced-tiny，AudioSet 527 类），只在已检出人声的片段上判断是不是歌，缺了它录音照常、只是不挡别处放的歌。新下载时随语音模型一起取，早先装好的由后台任务补下；同样逐个校验 sha256。来源是副本里的同名压缩包，失败再走上游 `audio-tagging-models/sherpa-onnx-ced-tiny-audio-tagging-2024-04-19.tar.bz2`（28531989 字节，sha256 `84baf315b57d61aa69480c4fee878dab54cbc7be3e877db334e65d8b087e23c3`），只解出下面两个文件：

| 文件 | sha256 |
|---|---|
| `audio-tagging/model.int8.onnx` | `73aa22e783115f6a4ae169b36089907e07d0fd44795595eddea9c1bfc74cc945` |
| `audio-tagging/class_labels_indices.csv` | `cdd1049833c4b86127c2773ac0d14a2754b6a6d0d1798002ed5c66e699708429` |

- SenseVoice 用 int8、4 线程（实验 2-A）。声纹向量 512 维，余弦相似度，向量先 L2 归一化。
- Mac、Windows 的手动补转使用 Whisper large-v3-turbo Q5_0。确认所选片段后，`cli.ts recovery-models` 从 ModelScope 或 Hugging Face 的固定版本取得权重，逐次校验 `models/whisper/ggml-large-v3-turbo-q5_0.bin`（574,041,195 字节，SHA-256 `394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2`）。随应用提供的 whisper.cpp v1.8.3 推理库在补转进程中复用模型，逐个读取所选片段的单声道 16 kHz 内存样本。下载或推理失败可在原录音保留期内重试。第 5.6 节的自动转写使用 SenseVoice。
- app 需要：Info.plist 的 `NSMicrophoneUsageDescription`、`NSAudioCaptureUsageDescription`；hardened runtime 的 `com.apple.security.device.audio-input` entitlement；加载自带 dylib 需要的库校验设置（同证书签名，不行再加 `disable-library-validation`）。

### 5.2a 云端转写（2026-12-11）

规则见 `docs/rules/distill.md`“云端转写”。服务商登记在 `packages/model-settings/transcription-presets.json`，由 `bun packages/model-settings/generate-transcription-presets.ts` 生成 Mac 的 `CollectorCore/TranscriptionPresets.generated.swift` 和 Android 的 `audio/TranscriptionPresets.generated.kt`，测试核对生成文件与登记一致。各端用 `schema/fixtures/transcription-requests.json` 的同一组请求和失败样例测试自己的实现。

- 只替换“把一段人声转成文字”这一步：切段、认“我”、分说话人、去回声和音乐都在本机照旧，发出去的只有要转写的那段人声，16 kHz 单声道 16 位 PCM 的 WAV（44 字节头）。
- `openai-transcriptions`：`POST {base_url}/audio/transcriptions`，multipart 的 `file`（`audio.wav`，`audio/wav`）和 `model`，取返回的 `text`。`chat-input-audio`（百炼 `qwen3-asr-flash`）：`POST {base_url}/chat/completions`，JSON `{"model","stream":false,"messages":[{"role":"user","content":[{"type":"input_audio","input_audio":{"data":"data:audio/wav;base64,…"}}]}],"asr_options":{"enable_itn":false}}`，取 `choices[0].message.content`。地址末尾的 `/` 去掉再拼。结果去掉 `<|…|>` 标签和首尾空白；空结果按“这段没有话”处理，不退回本机。
- 片段超过预设的 `max_seconds` 或 `max_bytes`、没有网络、超时（30 秒）、返回 401/403（key 无效或欠费）、429、5xx 或不是预期的 JSON，这一段都改用本机模型；本机模型没下载就按原来的规则排队重试。失败只记错误类别（`key`、`busy`、`server`、`response`、`network`）和次数，不记录音频和返回正文。
- key 存在 Mac 钥匙串或手机加密库，不写进设置文件、日志、命令行参数和环境变量，界面只显示“已设置”。百炼地址里的 `{WorkspaceId}` 由用户填。
- 中枢不参与：音频不经中枢，记录格式不变（`capture.method` 仍是 `asr`），只带文字和质量指标。

### 5.3 本机音频存储（采集端和转写进程共用）

```
<数据目录>/audio/<YYYY-MM-DD>/<conversation_id>/   # conversation_id 是 ULID，也是记录的 source_ref
  meta.json        # 加密元数据，旧明文在首次可写读取时迁移
  mic-0001.enc …   # 每个 VAD 人声段一个文件：16kHz 单声道 AAC（或 Opus），整段 AES-GCM 加密（CryptoKit combined 格式）
  sys-0001.enc …
  audio.pack       # 已结束的场次可合并上述密文和对应 .timing
```

- Mac 转写进程只合并已完成或跳过、没有待发送转写、没有删除状态的场次。原密文顺序拼接，末尾是加密的 JSON 数组（每项为文件名 `name`、字节数 `bytes`、SHA-256 的 Base64 `digest`）和 4 字节大端索引密文长度。索引用设备音频密钥 AES-GCM 加密，AAD 为 `tacit/audio-cut/1/<conversation_id>/pack-v1`。整包最多 64 MiB，索引最多 4 MiB。未节省分配空间时沿用散文件。共用样例见 `schema/fixtures/audio-pack.json`。
- 发布前重新读取并校验，落盘后逐项与旧文件比较，相同才逐个移除重复文件。中断时认正式包，包损坏时拒读。逐句删除先在独占锁内完整还原、逐项核验并移除正式包。备份继续使用原 AAC 和时间信息。Mac 的 `speakers.json` 保留原加密外层，内部可存 `00 53 50 5a 01`、4 字节大端原长及 DEFLATE 字节，解压上限 8 MiB。
- 离线维护先停止采集和转写，再用新版应用包内的 `Contents/MacOS/ra-audio-worker --pack-audio <数据目录>`。回退到不支持合并的版本前，用同一程序运行 `--unpack-audio <数据目录>`，确认成功且 `failed=0` 后再更换应用。还原会检查本机和所有远端绑定留在这台 Mac 上的各代录音。裁切未完成或状态不可读时会报告失败，先在新版处理后重试。还原需要临时空间，失败时保留尚未还原的正式包。

- 密钥：钥匙串 service `tacit`（兼容旧 `record-anything`）、account `audio-key-hex`，32 字节的十六进制，首次使用时生成。只通过 `/usr/bin/security` 读写（和 hub 的 `db-key` 一样），10 秒超时；写入经 `security -i` 从标准输入传命令，密钥不出现在进程参数里，以读回为准（`CollectorCore/SecurityCLI.swift`，查看缓存的 `viewer-cache-key` 同样）；旧版 account `audio-key`（SecItem 存的二进制）在第一次读取时迁移过来并删除。安全边界：由于采用 `/usr/bin/security` 避免自签名重装反复弹窗，同用户下其他本机进程也可调用该工具读取这些条目，这不构成本机同用户恶意程序的权限隔离。
- `meta.json`：`{ id, t_start, t_end（未结束为 null）, segments: [{ file, track: "mic"|"sys", t_start, t_end, dbfs }], meeting_apps: [bundle id], status, updated_at }`。
  - `status`：`open`（还在录）→ `closed`（等转写进程）→ `waiting_me`（还没有"我"的声纹，只留本机）/ `skipped`（判定没有"我"，不留记录）/ `done`（已写 History）/ `failed`（附 `error`，下次重试，最多 3 次）。
  - `meeting_apps`：对话期间**正在用麦克风**的会议软件（腾讯会议、飞书、Zoom、Teams、FaceTime、微信；用 Core Audio 进程对象的 `kAudioProcessPropertyIsRunningInput` 判断，只开着不算），用于"有会就保留"例外。（2026-11-09 真机验证：微信通话、腾讯会议都能识别）日历例外（2026-11-09 补上）已随日历来源在 2026-11-22 撤下，旧元数据里的 `com.apple.iCal` 仍按会议处理。转写进程的判断逻辑不变。
- 写文件先写临时文件再改名；meta.json 只由当时持有该对话的一方写（采集端写 `open`/`closed`，之后由转写进程写）。
- 清理：`t_end` 早于"现在 − 保留天数"的对话目录整体删除，不管状态。一键清理删掉 `t_end` 早于清理时刻的全部目录（还在录的不删）。删除用普通删除，不另外覆写。
- 麦克风权限检查：录音开着、连续 10 分钟麦克风这路 < −70 dBFS 时，菜单显示"麦克风可能没有权限"。
- Windows（2026-11-29）：目录结构、`meta.json` 字段和状态流转相同，来源 `windows.audio`，数据目录 `%LOCALAPPDATA%\tacit-data`。不同之处：
  - 段文件是 16 kHz 单声道 16 位 FLAC（纯 Rust 编解码），整段 AES-256-GCM，`nonce(12) ‖ 密文 ‖ tag(16)`；
  - `meta.json` 和 Mac 一样整份加密（`RAAE1` 头加 GCM，AAD 为 `meta.json`），读取时也认明文；
  - 音频密钥 32 字节随机，DPAPI（当前用户）封在 `<数据目录>/audio-key.dpapi`；
  - `meeting_apps` 存小写程序名（如 `zoom.exe`、`ms-teams.exe`）。通话从系统的声音会话认：会议应用有正在使用的麦克风会话，并且在放声音（Zoom、腾讯会议、Webex 没出声时也算）。读不到声音会话时改看麦克风使用记录（`CapabilityAccessManager\ConsentStore\microphone`，`LastUsedTimeStop == 0` 且进程在跑）。日常说话和每场会议各存一段录音，规则同 Mac；
  - 采集用 WASAPI。麦克风一路默认“自动”（见 `docs/rules/windows.md`）。系统声音一路在通话时只收会议应用那套进程的声音（process loopback）；这套进程不能单独采集，或一场通话分在几套进程里时，收默认输出设备的声音，只留会议时段的。其余时间默认输出只用来消回声，不写进录音；
  - 麦克风权限还要看系统隐私设置“允许桌面应用访问麦克风”，被关时顶部提示行给出打开系统设置的按钮。

### 5.4 hub 接口（都要 Bearer token 和 Host 校验）

| 方法 | 路径 | 谁调用 | 说明 |
|---|---|---|---|
| GET | `/v1/audio/sync?device` | 采集端，每 5 分钟和每次启动转写进程前 | `{ retention_days, purge_before: string\|null, voiceprint: { vector: number[512], threshold } \| null, sample_requests: [{ id, speaker_id, conversation_ref, local }], delete_conversations: [conversation_ref] }` |
| POST | `/v1/audio/sync/ack` | 采集端 | `{ device, purged_at?, deleted?: [conversation_ref] }`，hub 收到后不再下发这些删除和清理 |
| POST | `/v1/audio/embeddings` | 转写进程 | `{ device, conversation_ref, t_start, t_end, speakers: [{ local: "S1", track, seconds, centroid: number[512] }] }` → `{ speakers: [{ local, speaker_id, label, is_me }] }`。同一 `conversation_ref` 重复上传就覆盖 |
| POST | `/v1/audio/conversations/:ref/skipped` | 转写进程 | 判定没有"我"：hub 删掉这段对话的逐条声纹行，说话人的聚合中心保留（不到 6 秒的碎片除外，见下面"清理空壳"） |
| POST | `/v1/audio/samples` | 采集端（转写进程截取） | `{ request_id, clips: [{ mime: "audio/mp4"\|"audio/wav", data: base64 }] }`，每个说话人最多 3 段、每段约 10 秒 |
| GET | `/v1/audio/samples/:id` | 网页 | 返回音频二进制，`Cache-Control: no-store` |
| GET / PUT | `/v1/audio/settings` | 网页 | `{ retention_days }`，0–365 的整数，默认 7；0 表示不自动清除，手动清理和按记录删除仍生效 |
| POST | `/v1/audio/purge` | 网页 | 一键清理：记下 `purge_before = 现在`，采集端下次同步时执行 |
| GET | `/v1/speakers` | 网页 | `{ speakers: [{ id, label, name, is_me, confirmed, conversations, seconds }] }` |

- 网页的 CSP 加 `media-src 'self' blob:`（样本用 fetch 带 token 取回后转成 blob 播放）。

**Android 原声与清理（设备协议 v1）**。上表的 HTTP 接口和旧设备请求保留原形。Android 通过已认证的设备操作声明 `audio.sync { device_local_audio: true }` 时，只返回 `{ purge_before: string | null, delete_conversations: string[] }`。时间为带时区的 RFC 3339；两个字段总是存在，空操作为 `null` 和 `[]`。只执行已认证目标对本机素材的明确清理，成功持久化后用原 `audio.sync.ack` 确认；丢回执可重放，不能影响同名的其他设备或此后新录的素材。自动到期只读手机设置（0–365 天，0 表示永久）。电脑改天数、同步重试或配对结束均不触发到期清理。手机升级时先把最后实际生效的天数（包括 0）持久保存；原先无电脑值则保留本机值。迁移本身不清理，须先于冷启动维护、查询、播放和断开，失败时保留原数据供重试。样例见 `schema/fixtures/device-local-audio.json`。

### 5.5 hub 存储（`user_version` 5）

```sql
speakers(id TEXT PRIMARY KEY,            -- ULID
         label TEXT NOT NULL,            -- 临时标签："说话人 A"、"说话人 B"…，按创建顺序
         name TEXT, is_me INTEGER NOT NULL DEFAULT 0,
         mic INTEGER NOT NULL DEFAULT 0,  -- 曾上传麦克风声纹；清理逐条声纹不重置，合并时取两者的或
         status TEXT NOT NULL,           -- new | asked | confirmed | ignored | merged
         merged_into TEXT, centroid BLOB NOT NULL,   -- 512 个 float32，按秒数加权平均后归一化
         conversations INTEGER NOT NULL DEFAULT 0, seconds REAL NOT NULL DEFAULT 0,
         created_at TEXT NOT NULL, updated_at TEXT)
voice_embeddings(conversation_ref TEXT NOT NULL, local TEXT NOT NULL, device TEXT NOT NULL,
                 speaker_id TEXT NOT NULL, track TEXT NOT NULL, seconds REAL NOT NULL,
                 centroid BLOB NOT NULL, t_start TEXT NOT NULL, t_end TEXT NOT NULL,
                 PRIMARY KEY(conversation_ref, local))
voice_samples(id TEXT PRIMARY KEY, speaker_id TEXT NOT NULL, request_id TEXT NOT NULL,
              mime TEXT NOT NULL, data BLOB NOT NULL, created_at TEXT NOT NULL)
sample_requests(id TEXT PRIMARY KEY, speaker_id TEXT NOT NULL, device TEXT NOT NULL,
                conversation_ref TEXT NOT NULL, local TEXT NOT NULL,
                created_at TEXT NOT NULL, fulfilled_at TEXT)
audio_settings(k TEXT PRIMARY KEY, v TEXT)  -- retention_days、purge_before、me_threshold、待下发的删除
```

- **聚类**（规则，不调模型）：上传的每个说话人中心和已有说话人（`status` 不是 `merged`）比余弦，最高的 ≥ `match_threshold`（起始 0.5）就归入并更新中心，否则新建 `new` 说话人。阈值是实验 2-C 的起始值，要用真实录音再调。
- **首次确认本人**：尚无本人声纹时，每次最多排一个确认项。候选沿用现有时长门槛，麦克风累计 2 段且达 15 秒或累计 45 秒，单有系统声音则累计 3 段且达 30 秒或累计 120 秒。确认项请求声音最足的 3 段试听样本。上传 embeddings 和 `/v1/audio/sync` 都会检查。已有待确认项仍可处理。
- 来源由 `speakers.mic` 持久记录：每次上传 `track="mic"` 置 1，逐条声纹被跳过、删除或保留期清理后不重置；合并说话人时保留任一方的麦克风来源。数据库 v10 在 `BEGIN IMMEDIATE` 事务内先查列再添加，按现有 `voice_embeddings` 的麦克风行回填，可重复打开。
- 待确认操作（`POST /v1/pending/:id`）：`me`（就是我：`is_me=1`、`name="我"`）、`ignore`（不是我）。声音项不再接受 `rename`、`merge_into`（2026-12-06）。处理后删掉这个说话人的试听样本。`GET /v1/pending` 里 voice 项的 payload 补 `{ speaker_id, label, conversations, seconds, samples: [{ id, mime }], samples_pending: bool }`。
- 标了"我"或起了已有的名字：确认后立即和已确认的同名说话人（"我"按 `is_me`）合并，不留多个"我"。
- **只留我**（2026-12-06）：有一个 `is_me=1` 的说话人后，`/v1/audio/sync` 和标出“我”时删掉其余所有说话人（被并进“我”的旧编号除外）连同它们的 `voice_embeddings`、`voice_samples`、`sample_requests`，没回答的声音待确认项记成 `resolution='forgotten'`。上传 embeddings 时不当场删：返回的 `speaker_id` 紧接着要用于 `/v1/audio/lines`。删除前先记下 `label_seq`。`conversation_lines` 里指向已删说话人的 id 保留，显示时同一个 id 在这段里是同一个“对方 N”；正文写的是不编号的“对方”时照样显示“对方”。
- **清理空壳**：`status=new`、没有任何逐条声纹、转写里也没按 id 引用、没有别人并进来的说话人，累计不到 6 秒或超过录音保留期没更新的直接删掉（对话跳过、删除、`/v1/audio/sync` 时检查）。编号只增不减（`audio_settings.label_seq`），删掉的编号不再发出。
- `voiceprint` 下发 `is_me=1` 的说话人中心（有多个时按秒数加权合并），`threshold` 取 `audio_settings.me_threshold`，默认 0.49。
- **删除联动**：删掉一条 `source=mac.audio` 的记录时，同一事务里删掉它 `source_ref` 对应的 `voice_embeddings` 行，并把 `source_ref` 加进待下发的 `delete_conversations`，采集端删本机音频后回 ack。

### 5.6 转写进程与 History 记录

每段 `closed`（和"我"的声纹变化后的 `waiting_me`）对话：

1. 解密各段，每路按 3 秒窗口算声纹，在对话内聚类并计算中心。没有本人声纹时上传 5.4 的 embeddings 供首次确认，非会议只上传麦克风这一路。有本人声纹后，新对话的声纹比对在本机完成。
2. 判断要不要转写：
   - 没有 `voiceprint` → `waiting_me`，不转写；
   - 麦克风这路有本地说话人中心和 voiceprint 的余弦 ≥ threshold，或 `meeting_apps` 非空 → 转写；
   - 否则 → `skipped`，调 `/skipped`，不写记录。
3. 转写每个人声段（SenseVoice）。**去回声**：非会议中，麦克风与系统声音时间重叠、且转写文字相似度 ≥ 0.6 或文字覆盖率 ≥ 0.6（至少 4 个字）时，丢掉麦克风那一段。`meeting_apps` 为空时，系统声音这路只转写和麦克风段重叠的部分，去回声后不写进记录。
   会议中（`meeting_apps` 非空）隐藏麦克风段必须同时满足声纹相似度 ≥ 0.55、文字被邻近系统转写覆盖 ≥ 0.6（沿用 `removeEcho` 的 coverage，时间前后各放宽 3 秒、按时间拼接系统文字），不按说话人扩大隐藏范围；非会议维持原有声纹隐藏规则，保留期内旧录音由 v4 缓存触发重认并重新上传逐行标记。
4. 写一条记录，经 `POST /v1/ingest`：
   - `source: "mac.audio"`，`source_ref: conversation_id`，`kind: "span"`，`t_start`、`t_end` 取对话首尾。
   - `title` 由时间段和出现的角色生成，例如 `对话 · HH:MM–HH:MM · 我、对方`。
   - `body`：每段一行 `[HH:MM:SS] 标签：文字`，按时间排序。
   - 麦克风声纹中心达到本人阈值的段标记为“我”，其余按这段对话里第一次开口的先后标记为“对方 1”“对方 2”，认不出是谁的短句和归并后仍不到 6 秒的说话人标“对方”；新记录的 `people` 为空数组。
   - 去掉仅符号的识别结果。对话有明显主语言时，时长不足 2 秒且只有一两个字或一个短英文词的异语言片段照实写进 History，入库确认后立即给可读版提交一份收起结果。后台未声明重听能力时，沿用原有的短异语片段清理。`capture.confidence` 在模型提供时保留各段均值。
   - `context: { app: 第一个会议软件或 null, extra: { speech_seconds, mic_dbfs, sys_dbfs, tracks } }`。
   - `media: [{ path: "audio/<日期>/<id>", kind: "audio", expires: t_end + 保留天数（不自动清除时为 null） }]`。
   - 旧转写及说话人身份仍可按原有 ID 查询。改名和归并通过已有的说话人关系显示。
5. 处理样本请求：每个请求只取对应本地说话人最长的一段连续人声，不超过 10 秒，上传 `/v1/audio/samples`。对话已经被清理的，请求留着，网页显示"样本待取"。

- 采集端启动转写进程的时机：有 `closed` 对话且距上次运行 ≥ 10 分钟，或收到新的 voiceprint，或 hub 有未完成的样本请求（同样间隔 ≥ 10 分钟）；同一时刻只跑一个；处理新录音用 utility 档，写完后整理旧录音时自己降到后台档（`setpriority`，2026-12-17）。
- 提炼切片：`mac.audio` 的分组键是 `audio:<source_ref>`，每段对话一个片段。
- Mac 从后台查询同一场的成员，在该场最后一句后满 10 分钟再用共用判定样例筛掉需要保留的语言片段，只重听少数候选。续录后重新核对成员和末句时间。同一根和有效原始版本只结算一次，有人工修正时跳过。新录音的行号、语种、实际帧区间和时长用原音频密钥保存在原有加密元数据中。旧录音无该字段，语种按未知计。索引写入失败仅记诊断，首轮照常发布。完成或放弃、原声到期、根被删除或退出录音授权后清除索引。
- 原声过期、已删、无法解密或模型故障时沿用首轮文字。正常返回的重听文字如果有文字或数字、并非纯语气词、标签等于主语言，即可替换。中文和粤语视为同一类，有汉字也可判为中文。其余收起。样例见 `schema/fixtures/conversation-language.json` 的 `relisten_outcome`。

### 5.7 Windows 转写进程（2026-11-29）

规则同 5.6，参数和纯逻辑从 Mac 的 `AudioWorkerLogic` 逐条移植（`windows/src-tauri/src/transcribe/logic.rs`，共用 `schema/fixtures/speaker-consolidation.json`）。和 Mac 不同的几处：

- 转写进程是 `Tacit.exe audio-worker --data-dir … --device … --transport stdio`，不另出可执行文件（安装、更新、签名保持一个文件，sherpa-onnx 的 DLL 已在 Tacit.exe 旁边）。`main` 在启动 Tauri 之前按第一个参数分流。进程拿不到管理令牌和设备私钥，发给后台的请求经标准输入输出交给 Tacit 代发，只放行录音用到的操作和 `windows.audio` 记录。连着另一台电脑的后台时另带 `--remote-delivery yes`。启动时用 `BELOW_NORMAL_PRIORITY_CLASS`、无窗口，写完新录音去整理旧录音时自己降到最低优先级和省电档。标准错误按行写进 `logs/audio-worker.log`（对话 ID、状态、段数、耗时、峰值内存和固定的错误类别，不含文字）。
- 启动时机见 `transcribe/launcher.rs`，规则同 Mac：有 `closed` 对话马上启动（转写进程崩溃后 10 分钟内不再因此启动）；新的“我”的声纹马上启动；失败重试、未完成的样本请求、到点的重听、没登记的原始转写，以及有声纹时仍 `waiting_me` 的对话和确认声纹前存下的会议，距上次运行满 10 分钟才启动；模型没下完、已有一个在跑时不启动；转写进程以 1 退出或启动失败后 60 秒内不再启动。同一时刻只跑一个。暂停只停记录，录好的照常转写。
- 连着另一台电脑的后台时，还没转写的录音不按保留天数清掉，等连上再写；“清除全部原始音频”照清。
- 本机保留期清理和后台下发的删除在转写进程运行期间等待（它读 `closed` 对话），退出后立刻再同步一次并 ack；转写读到一半目录消失（人工删除）不算失败，也不会把目录写回来。服务暂时不可用（连不上或 5xx）时对话保持原状态、不扣重试次数，进程退出，之后再启动；4xx 才算这场对话自己的失败。
- 说话人缓存 `speakers.json`（窗口位置、声纹、hub 说话人 ID，无文字无音频）放在对话目录里，格式和 `meta.json` 相同（`RAAE1 ‖ nonce ‖ 密文 ‖ tag`，AAD 为文件名）；首次上传前落盘，重跑和样本请求沿用同一套 `S<n>` 编号；版本号 4（Mac 同一套规则版本），规则变了就重建。
- 音频是 FLAC，没有 AAC 的编码填充，不需要裁掉开头的 2112 个采样。
- 记录的 `id` 就是对话 ID（同时是 `source_ref`）：响应丢失后重发是重复而不是第二条记录。`context.app` 写第一个会议软件的小写程序名（如 `zoom.exe`）；说话人标签同 5.6。写入前按外壳的 `redaction.rs` 脱敏，回执按“Mac 待发送记录”一节的规则校验（接受 + 重复 + 拒收等于批大小）。
- 第一次上传声纹之后，同一次运行再取一次 `/v1/audio/sync` 处理刚排出的试听样本请求，让“这是你的声音吗”出现时就带着可听的样本（Mac 要等下一轮）。
- 确认声纹前存下的会议，拿到声纹后按真实声纹重标麦克风那一路的句子（`/v1/audio/lines`，同 Mac）。哪几句待定先写进 `speakers.json` 再上传原文；400、404、409 算最终答复，其余下次再试。Windows 没有按旧规则写下的记录，不重认旧版本的。
- 查看窗口取样本用受限命令 `audio_voice_sample(id)`：只请求 `/v1/audio/samples/<id>`，只放行 `audio/*`，最多 2 MiB，字节以 base64 交给页面；用户回答后 `audio_voice_resolved()` 让同步任务立刻再跑一轮。

### 2026-11-13 维护契约补充

- 候选活动 `frames.status=candidate`，过期后 `candidate_expired`；模型明确忽略仍为 `ignored`，不改变候选成熟、过期、日记规则。旧库尚在候选列表中的帧按列表恢复状态；早已过期且被旧实现丢失分类依据的 `ignored` 不猜测、不重分类。
- Mac、中枢与 Android 的同路声纹归并共用 `schema/fixtures/speaker-consolidation.json` 测试向量（6 秒长说话人门槛、0.5 长段合并、0.3 短段附着）；中枢仍额外保护已确认的“我”和跨对话的 0.55 阈值。
- 音频目录扫描和保留期清理由独立串行队列执行，合并重复扫描请求；转写启动与维护互斥，维护结果回到音频状态队列，较旧的扫描不能覆盖刚结束的对话。状态发布只读内存快照。音频片段编码及加密写盘仍顺序执行并受现有背压保护。
- 日志每 30 秒检查：活动文件达到 5 MiB 时保留最近 5 MiB 到 `.1`，旧 `.1` 变 `.2`；超过两份移除。采用 copy-truncate 以保持 launchd 的打开句柄，轮转瞬间少量并发日志可能丢失；不用于审计持久化。单次突发可短暂超过上限，旧大文件也只读取上限长度到内存。文件权限 0600，拒绝链接。Windows 没有 launchd 代写，后台和整理进程自己把 JSON 行追加进 `hub.log`、`distill.log`，应用自己的事件写进 `collector.log`（名称同 Mac 的 `DiagnosticLog`，另有 `setup_finished`），轮转由后台统一做。

### Mac 待发送记录（2026-11-13）

- 写入后台串行队列后先脱敏、AES-GCM 加密至 `outbox/<record-id>.enc`；目录 0700、文件 0600，拒绝符号链接。原子发布及文件/目录 fsync 后才交给 HTTP 发送。入队至后台写入完成之间仍有短暂内存窗口，不能承诺任意时刻强退零丢失。
- 使用现有设备音频密钥，经 `/usr/bin/security` 获取；无需新的密钥配置。恢复以 5000 条为内存窗口，其余密文继续保留、随发送补入。
- 只有有效入库回执的 accepted + duplicates + rejected 等于批大小、计数非负、拒收索引有效且唯一，才删除对应密文；响应丢失时重发由 record id 去重。音频转写共用此回执校验。
- 损坏密文、错误密钥和链接不静默删除；显示保存/恢复错误。存储不可用时只有原有有界内存退路。`queue` 统计总待发（包括磁盘和待写入），`queuePeak` 仍只统计内存窗口峰值。

### Windows 待发送记录（2026-12-18）

脱敏、回执校验、磁盘上限和丢最旧的规则同 Mac，不同的是：

- 一次收到的记录按批写成 `outbox-windows/<毫秒时间戳>-<序号>-<条数>.bin`，用 DPAPI（当前用户）加密，落盘后才发送。保存和发送是两个任务，后台没响应时新记录照样落盘。0.5.0 之前的文件名没有条数，照常读取。
- 每个文件最多 200 条、约 576 KiB，正好装进一条信箱消息；更大的单条独占一个文件。发送时把攒下的小文件合成一个请求，本机和直连最多 200 条、4 MiB。单条超过 4 MiB 的任何后台都不收，直接记为拒收。
- 解不开的文件移进 `quarantine`，不删除。磁盘写不进去时留在内存里重试，最多 5000 条。

### 运行记录与原文读取（2026-11-13）

- `get` 接受原始记录 ID。`brief` 只返回元数据；`detail/evidence` 返回有效修正版正文及 `body_range`（Unicode 码点）。单页完整 JSON 小于 38000 字符，`next_cursor` 续读；修正后旧游标返回 409，删除后返回 404。事项依据的 `records[].relation` 区分 `support`（被事实引用）和 `activity`（归属活动），前者也不等于人工核实准确。
- `/v1/runtime/models` 按时间与 ID 翻页，兼容旧 `llm_usage` 元数据；`/v1/runtime/calls/:id` 读取快照；`/v1/runtime/background?source=hub|distill|collector` 只读固定日志中的结构化状态字段。全部需要管理令牌，Agent 受限令牌不能访问。
- v11 在现有加密数据库增加 `runtime_calls`。分别记录提供方返回、schema 校验、业务采用状态；采用状态与业务写入共用事务。旧调用采用情况为 unknown，正文为 not_recorded，不用当前内容补造。
- 正文写入前脱敏，保留 7 天，启动、每 30 分钟及读取/写入时清理过期正文。输入保存完整构造请求、schema 和短 ID 对照；输出先完整脱敏，再截取前 128000 UTF-16 代码单元并标明截断。CLI 只记录交给命令的输入和可见返回，不承诺内部完整网络请求。
- 删除任一原始记录时，同事务清空所有现存模型/项目进展快照正文；内容修订号在发送前、结果保存和业务采用前检查，迟到响应不得写回已删除正文。修正不清除已有快照，但使旧请求结果失效。快照存储失败阻止本次模型整理，普通采集与查询继续。
- 项目进展保存当次实际返回文本，普通 AI 查询只留元数据与当前内容链接。正文存储失败的项目进展仍可返回，审计明确标记正文不可用。默认预算仍为 800 估算 token，条目带摘要截至时间和待整理提示。
- 新启动的 MCP 进程直接使用安装包内的固定运行目录。

### 操作回溯与诊断包

Mac 和 Windows 的「设置 › 数据与维护 › 诊断信息 › 报告问题」使用同一套管理接口。操作账本位于用户自己的加密库。事件字段以 `packages/diagnostics/operation-event.schema.json` 为准。每条因果链有一个 32 位十六进制 `trace_id`，每步有 16 位 `span_id` 和可空的 `parent_span_id`。`sequence` 是 Hub 接收序号，`event_at` 是发生时刻，`received_at` 是入库时刻。查询按进程内序号和步骤之间的父子关系还原顺序，互不依赖的事件再按接收序号排列。即使设备时钟回拨或结果先于开始事件入库，也能看出实际的操作顺序。

| 接口 | 输入 | 返回 |
| --- | --- | --- |
| GET `/v1/operations` | 可选 `from`、`to`（带时区时间，含端点）、`operation`、`status`、`trace_id`、`cursor`、`limit`（1–200） | `{runs,next_cursor}`，按开始时刻倒序 |
| GET `/v1/operations/:trace_id` | 操作编号 | `{run,events,links,root_causes,incomplete,truncated}`，最多 500 个事件；过期或不存在返回 404 |
| POST `/v1/diagnostic-cases` | JSON 对象，默认最近 15 分钟，可给 `minutes` 或 `from/to`，最长 7 天。可选 `category` 为 all、capture、model、sync、audio、interaction、plugin、agent。可用最多 50 个 `trace_ids` 限定操作 | 201，含 `id,created_at,expires_at,from,to,category,trace_ids,summary,schema` |
| GET `/v1/diagnostic-cases/:id` | 诊断编号 | 可复制的 `tacit.diagnostic.v1` JSON，在生成时固定，包含上述信息及 `traces`；过期或不存在返回 404 |

- 四个接口只接受本机管理令牌或配对管理设备。诊断编号用于定位，读取仍需鉴权。HTTP 回复标记 `no-store`；经信箱读诊断包时重新核验管理身份。全量内容只在用户选择分享时离开自己的设备和中枢。
- 有记录的本机操作返回 `X-Tacit-Trace-Id`。手动整理入队后，Hub 的 202 表示已接收；后台领取、重排、模型调用和终态通过持久化的请求编号关联。模型测试和批量接收按实际业务结果记成功或失败。模型运行记录与 Agent 读取审计可带 `trace_id`；升级前的条目返回 null。
- 事件记录固定动作、阶段、计数、错误类别和不透明编号。正文、错误原文、文件路径、搜索词、项目名和用户填写的模型名不进账本。已接入的边界包括 Hub 启动、Agent 读写、设备同步、转写状态上报和转写结果入库。转写引擎内部和外部 CLI 只以实际观测到的调用边界为据。
- 每个包最多 50 条链、240 个事件。筛选窗口内有失败事件的链优先。达到上限会标明截断；尚在执行、缺少父步骤、队列丢弃或进程已中断时标明证据不完整。失败原因引用同一条链下最具体的失败事件，成功重试可消除同一步之前的失败。独立操作不会仅凭发生时间相近而串联。
- Hub 写锁竞争时，事件由旁路加密 SQLite 队列暂存，最多 1024 批。取得写锁后按事件 ID 去重提交，确认后清除。队列满时记丢失时段与数量；若存储本身不可写，进程只能暂存在内存里。操作自开始时起最长保留 30 天，诊断包随其最早依据到期。模型正文和原文删除仍按上节执行。
- 普通成功轮询自请求开始 24 小时后不再可查，后台分批清理，包括升级前的明细。仅限白名单中的只读查询，要求步骤完整、成功返回且无重试、子操作、缺口或业务关联。其余操作、录音处理、AI 读取审计和用户记录仍按各自期限保留。
- `all` 和 `capture` 类别按时段生成的报告带 `capture_history.before`（每台设备、每个开关或权限在开始前最后一次观测，最多 50 条）和 `during`（时段内观测，含起止时刻）。记录带 `at_ms,device,control,target,value,trace_id,uncertain`，扩展来源另带 `source_ref`。观测按设备时间比较，设备重连后可重新生成报告。已知缺口跨过先前观测、覆盖到区间起点前时，该项标记存疑。同一来源在同一毫秒的观测冲突则显示未知。诊断包到期时间计入先前观测，观测与普通操作事件合计最多 240 项，截断时会注明。汇总里的 `capture_count` 单独计观测条数。按 `trace_ids` 限定时仅返回所选操作。

- 新增录音状态、读麦克风故障、同步结果和按钮操作按原发生时间滚动保留 7 天。查询时剔除已到第七天的事件，后台维护时清理落盘数据；事件晚到、重放、换设备或重新生成报告都不改原到期时间。诊断包取所有依据的最早到期时间。30 天运行元数据和 7 天加密快照沿用原期限。独立观测可以出现在操作经过里，按钮的时间与故障接近也不能据此认定因果。

Mac 时间线的加载、整理和录音转写故障行另有公开报告入口。它从本机生成版本、固定问题类别、时间范围（本地时间，精确到分钟，不写时区）、恢复状态、证据缺口和近期按钮 ID。预览、复制和 GitHub 草稿使用同一份标题与正文。公开报告当中没有诊断包、关联编号、原文或私密环境信息。连不上后台或只有查看权限时仍可预览。仅在用户点「在 GitHub 打开」后构造外部草稿，百分号编码后的完整 URL 最大 1,800 字节。超限时依次删减完整步骤并收为标题与要点，要点仍放不下时提供复制。问题由用户在 GitHub 提交。

### 设备补传操作事件

配对设备通过加密协议调用 `operations.publish`。中枢采用信封验证过的设备身份。非配对的本机桌面采集端使用带管理令牌的 `POST /v1/operations/publish`，在同一请求体增加本机 `device`。两种身份各有独立的编号空间。采集、查看、管理设备均可提交自己的事件，查看报告需要管理权限。

| 字段 | 约定 |
| --- | --- |
| `events` | 每批至多 64 项，每项含 `trace_key,operation,seq,at_ms,phase,outcome`，可带 `attrs`。操作限于 `sync.upload`、`audio.transcribe`、`plugin.run`、`capture.state` 及下表短期观测。同一次操作使用随机 32 位小写十六进制编号，重试沿用。 |
| `seq` | 业务操作内序号持久递增，1 为 intent，2 为 accepted，后续为 attempt、state、error 或最终 result。独立观测只有一条，序号为 1，阶段为 result。事件发生时保存毫秒时间戳，重发使用原值。 |
| `attrs` | 固定状态、错误类别、是否可重试及非负计数。设备不能提交自行填写的名称、文字或父子关系。 |
| `gaps` | 可选，每批至多 16 项。只含随机 `id`、丢失区间 `from_ms,to_ms` 和计数 `dropped`。同一缺口重复提交时取最大累计数。 |
| 回执 | 成功后返回 `{accepted,gaps}`，含已接收的重放项及已超过各自保留期的项（短期观测 7 天，其他事件 30 天）。单批原子提交，确认后设备才可移走该批。格式错误和相同序号内容冲突返回 400。 |

`capture.state` 的 `attrs` 只接受以下组合。每次观测产生独立编号，不能作为业务写入的 `operation_context`。

| control | target | value |
| --- | --- | --- |
| pause | collector | paused、resumed |
| source | screen、ocr、audio、wechat、agent-sessions、browser、extension | enabled、disabled |
| permission | 同上 | granted、denied、undetermined、not_required、unknown |

仅 `extension` 需带 32 位十六进制 `source_ref`。设备在当前中枢绑定内匿名标识扩展，中枢再按发布身份派生报告中的编号。报告可区分扩展，不含插件名、路径或权限提示原文。

以下短期观测的 `attrs` 恰好包含对应的一项。同步等待表示未确认结果，跳过与撤销配对表示有意结束，仅实际失败标记失败。录音状态只记真实变化，由采集端消除同一录音的重复开始、停止、系统静音和恢复。读失败与停止分别记。特定按钮的发起和确认使用不同 ID。

| operation | 唯一 attrs 字段 | 固定值 | outcome |
| --- | --- | --- | --- |
| `audio.recording.state` | `recording_state` | started、stopped、system_muted、resumed | succeeded |
| `audio.recording.read_failure` | `error_code` | read_failed、device_lost、permission、unknown | failed |
| `sync.result` | `sync_result` | succeeded、waiting、skipped、revoked、failed | 依次为 succeeded、unknown、cancelled、cancelled、failed |
| `ui.button` | `button_id` | [共用登记表](../packages/diagnostics/button-ids.json) | succeeded |

设备以 `operations.capabilities`（请求为空对象）确认能力。本机管理令牌可用 `GET /v1/operations/capabilities`。仅当回复为 `{recent_events:1}` 才发送上表短期观测。旧中枢没有这个能力时，短期观测留在对应绑定的待发队列内，其余旧事件照常投递。本机预览读独立的加密近期历史，收到回执及更换绑定后仍从本机可读。7 天按原 `at_ms` 计算，达到边界的项按已接受回执处理，避免反复投递。

业务请求 `ingest` 及转写结果的 `audio.*` 写入可带 `operation_context: {trace_key,operation,seq}`，其中 seq 指向发送时的 attempt。中枢按认证身份生成报告里的 trace_id，回溯时把这次收到的业务请求挂在对应尝试下面。旧采集端照常上传。业务请求先到时，报告会显示中枢实际收到的步骤并注明证据缺失。补传打乱顺序、重复到达、两台设备选用同一编号都不会合并无关操作。恢复后的尝试和缺序号的操作不会被报告为已证实的根因。独立丢失区间只影响相应设备的证据。

手机批量 `ingest` 可带 `operation_contexts` 数组，各项按 `records` 的原始位置排列，私密条目或无追踪依据的位置填 null。中枢按回执的拒绝位置为每次操作保留结果。回执混有新增和重复时，只为已确认的成功条目标记成功，不推断哪一条是重复。信封大小接近上限时优先投递原业务数据，设备仍保存实际回执。相同加密信封重投沿用同一次发送尝试。

## 6. 设备配对与同步（v3，2026-11-19）

Mac 或 Windows 中枢与 Android 之间唯一的通道。采集权限下只传手机自己采集的记录、它们的删除和修正，以及这些录音的对话总结（手机自写后上传，见 6.5）；2026-11-24 起手机可升为查看，额外按 6.9 接收中枢整理的各来源时间线（见 6.9 末尾的 Android 查看端说明）。

从 Mac 0.30.0、Windows 0.5.0 和 Android 0.28.0 起，手机在加密信封内给本节的操作名加 `phone/1/` 前缀（包括首次配对），外层信封、密钥和回执格式不变。电脑之间沿用原操作名。样例见 `schema/fixtures/phone-sync-version.json`。

- 新中枢在解密后、消费邀请或写入记录前拒绝旧手机请求，加密回复 426 和 `phone_update_required`。旧中枢不认识带前缀的操作，手机把已认证的“设备操作无效”或“配对信封只允许 pair”识别为需要升级。新中枢的同名操作错误带 `phone_sync: 1`，不会误报成升级提示。手机不再因 400 去掉音频、总结或回听字段重试。
- 信箱在确认手机支持新协议前只发唤醒或撤回通知。新手机只应用带 `phone_sync: 1` 的主动增量，旧的增量改由升级后拉取。旧请求收到 426 不算送达，手机保留原记录并重新发送。断开时托付给信箱的 `delete` 和 `leave` 保留原操作名，仍受身份、权限、归属和防重放检查约束。

### 6.1 加密与身份

- HPKE（RFC 9180）：DHKEM(X25519, HKDF-SHA256) / HKDF-SHA256 / AES-128-GCM。中枢用 `@hpke/core` + `@hpke/dhkem-x25519`，Android 用 BouncyCastle `org.bouncycastle.crypto.hpke.HPKE`；两端共用 `schema/fixtures/device-envelope.json` 的互通向量（中枢生成，Android 单测必须能解开并按相同输入复现密文以外的全部字段）。`hub` 和 `device` 含固定身份、`private_key_hex`（32 字节私钥的十六进制）和无填充的 `public_key_base64url`。`pairing` 和 `sync` 各含 `request` 与 `response`，两者均包含 `mode`、UTF-8 字符串 `info_utf8`、`aad_utf8`、逐字节比对的 `plaintext_json_utf8` 和线上 `envelope`。可将 `ephemeral_ikm_hex` 解码为字节并传入 RFC 9180 的 `DeriveKeyPair` 以复现封装密钥。用 `bun hub/test/generate-device-fixture.ts` 重新生成。
- 中枢长期密钥对：私钥 32 字节十六进制存钥匙串 service `tacit`（兼容旧 `record-anything`）、account `device-key`（经 `/usr/bin/security`，同现有密钥）；首次创建配对时生成，`hub_id` = 公钥 SHA-256 前 16 字节的 base32 小写。丢失后所有设备需重新配对。用新密钥创建邀请时撤销旧设备的配对和待下发变更，已入库的记录保留。
- 设备密钥对：手机本地生成 X25519，私钥用 Android Keystore 包裹的 AES 密钥加密后存本地；只把公钥交给中枢。
- `device_id` 由中枢在配对时分配：`android-` + 8 位 base32 小写。之后该设备上传的记录 `device` 一律是它；手机在发送时把本机记录的 `device` 改写为这个值（本地库里的原值不改）。

### 6.2 信封

所有设备请求都是 `POST /v1/device`，`Content-Type: application/json`：

```json
{ "v": 1, "device": "android-abcd2345" | null, "enc": "<base64url>", "ct": "<base64url>" }
```

- 配对请求 `device` 为 null，HPKE base 模式加密给中枢公钥；其余请求用 auth 模式（发送方是设备私钥），中枢据 `device` 取公钥，解不开即 401。
- `info` = `tacit-device-v1`；`aad` = UTF-8 的 `device` 值（配对时为空串）。
- 明文：`{ "op": string, "ts": RFC3339, "nonce": base64url(16 字节), "body": object }`。直连时中枢拒绝 `ts` 与本机时钟相差超过 10 分钟的请求，也拒绝该设备已用过的 `nonce`。中枢持久保存已用编号 31 天，详见 6.8.5。
- 响应：HTTP 200，`{ "v": 1, "enc", "ct" }`，中枢用 auth 模式（发送方是中枢私钥）加密给设备公钥，`info` = `tacit-device-v1/response`，`aad` = 请求的 `nonce` 字符串的 UTF-8 字节。明文 `{ "status": number, "body": object }`，`status` 沿用对应本机接口的 HTTP 状态语义，错误时 `body` 为 `{ error }`。
- 无法加密回复的错误用明文 JSON：400 信封格式错误；401 `{ "error": "设备未配对或已移除" }`（手机据此提示重新配对）；413 信封超过 8 MiB；503 数据库忙；500 内部操作失败。时间窗或重放校验失败时，能加密则返回加密的 `status: 400`。错误不带底层细节。

### 6.3 局域网监听

- 中枢在本机监听之外另起一个监听：`0.0.0.0:<lan_port>`，`lan_port` 读 `hub.json` 的 `lan_port`，默认 47824，允许 1024–65535 的整数。本机 `GET /v1/settings/hub` 的 `lan` 为局域网端口实际监听状态。**只有**存在未过期的配对邀请或至少一台 `local_only=0` 的已配对设备时才监听，最后一台远程设备移除且无邀请时关闭。
- 这个监听只接受 `POST /v1/device` 和 `GET /v1/device/hello`（无需加密，返回 `{ "hub_id", "v": 1 }`，供手机确认地址上是不是自己的 Mac），其他路径 404，不提供网页、MCP 和管理接口，也不做 Host 校验（安全靠信封）。
- Bonjour：Mac 采集端在中枢局域网监听开着时登记 `_tacit._tcp`，端口 `lan_port`，TXT `hub=<hub_id>`；中枢在 `GET /v1/settings/devices` 里给出 `lan.open`、`lan.port` 和 `hub_id`。
- 手机找 Mac 的顺序：上次成功的地址 → 配对邀请里的地址 → Bonjour 按 `hub_id` 解析 → 用户在手机设置里填的地址（任意 `http(s)://host:port`，例如 Tailscale）。每个地址先调 `hello` 核对 `hub_id`。2026-11-24 起，已知地址（上次成功、邀请里的、手填的）同时探测、每个最多 2 秒，按上面的顺序取第一个通的，都不通再做 5 秒 Bonjour；带时间预算的前台刷新总预算 7.5 秒，预算不够、没试完的那次不算失败，不进 5 分钟退避。2026-12-14 起，排在前面的地址一通就用，不再等后面不通的地址超时；只有移动数据（没有 Wi-Fi、有线和 VPN）时，跳过私有、链路本地和 `.local` 地址，也不做 Bonjour。

### 6.4 配对

管理接口（本机监听、管理令牌）：

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/v1/settings/devices` | `{ hub_id, current_device_id, lan: { open, port, addrs: ["192.168.1.5:47824"] }, pairing: { expires_at, role } \| null, devices: [{ id, name, platform, role, paired_at, last_seen, records, pending_changes }] }` |
| POST | `/v1/settings/devices/pairing` | 创建邀请（作废旧邀请），接收 `{ role? }`，普通邀请 10 分钟、管理邀请 5 分钟，均只可使用一次，重启后作废 → `{ uri, expires_at }`；打开局域网监听，端口绑定失败返回 409 |
| DELETE | `/v1/settings/devices/pairing` | 作废邀请 |
| PUT | `/v1/settings/devices/:id/name` | `{ name }` → `{ id, name }`，修改 Tacit 显示名，详见 6.11.2 |
| PUT | `/v1/settings/devices/:id/role` | `{ role }` → `{ id, role }`，详见 6.11.2 |
| DELETE | `/v1/settings/devices/:id` | 移除设备：删公钥和待下发变更；**已入库的记录保留**；最后一台管理设备返回 409；监听仍开着时，该设备的请求一律 401；关闭监听后连接失败 |

- `current_device_id` 在设备 op 中是已验证的调用设备 ID。本机 HTTP 返回本机登记的 Mac ID，尚未登记时为 `null`。
- `hub_id` 是当前中枢身份，尚未生成密钥时为 `null`。局域网监听开启时必须返回该身份，采集端启动或邀请用完后仍可登记 Bonjour。
- 邀请 `uri` = `tacit://pair?d=<base64url(JSON)>`，JSON 为 `{ "v": 1, "hub_id", "name": "<Mac 电脑名>", "pk": "<中枢公钥 base64url>", "code": "<16 字节随机数 base64url>", "addrs": [...], "expires_at", "role" }`。Mac 设置页把它画成二维码；手机扫码或粘贴。
- 手机发 op `pair`，`body` = `{ code, device_pk, name, platform: "android" }`。`code` 不对、过期或已用 → `status` 403。成功 → `{ device_id, hub_id, name, role, hub_name? }`，邀请作废，设备入库。`hub_name` 是中枢自身的服务名称（2026-11-24 起，供远端电脑显示已认证的后台名称；丢回执恢复的重放同样带上），旧中枢没有该字段时客户端用邀请里的 `name`。Mac 使用 `platform: "mac"`（分配 `mac-<8 位 base32>`），Windows 使用 `platform: "windows"`（分配 `win-<8 位 base32>`），均可用任一角色邀请。Android 可用 `collect` 或 `view` 邀请，不能用 `admin`（2026-11-24 起）。
- 同一部手机重新配对算新设备（新 `device_id`、新通信密钥，权限以新邀请为准），旧设备由断开时的 `leave` 退出列表，没送到时由用户移除。Android 在加密库按中枢保留经 Keystore 包裹的首次配对密钥，之后配对请求可带 `audio_continuity: { pk, enc, ct }`。它是用首次配对密钥认证的 HPKE 空内容，接收方是当前中枢，`info` 为 `tacit-android-audio-continuity-v1`，AAD 为 `<邀请码>:<新公钥 base64url>`。验证成功只关联公钥哈希，供录音通知和删除旧上传使用（6.6）。旧中枢忽略这个可选字段。移除设备时保留该哈希，中枢换身份时清除。旧通信密钥不能认证新设备请求。

**Android 配对回执**可附 `initial_voiceprint?: { vector: number[], threshold: number } | null`。新后台在认证 Android 配对成功后取当时的“我”，512 个有限数、向量非零，阈值为 0 到 1 的有限数。没有“我”明确回 `null`；旧后台缺字段。两者均走手机本机确认，此后电脑补登记也不会自动认声。向量仅随加密回执传递，公开邀请、设备列表、投影和日志均不含它。短期恢复记录保存首次回执原值；同一邀请码、请求公钥、后台、设备及有效期的校验照旧，直连和信箱重取同一结果。

手机仅在受理当前配对的已验证回执时尝试一次初始化，先保护已有本机“我”、人工标错和否决；回执重放、换电脑及之后的 `audio.sync.voiceprint` 均不能改写本机选择。“清除全部”清掉声音后，所有连接都不能再次种入，仍可手动确认。已配对旧手机升级先从自己的加密缓存迁移最后生效的向量和阈值，与手机上已确认的“我”并存；判断时人工“是我 / 不是我”、标错和历史标签优先于向量匹配。迁移和初始化中断可重试，不能把已消费、空值或已清除当成等待下一轮下载。未配对新手机可以立即自行认声。

### 6.5 操作

除 `pair` 外，中枢把信封里的 `device` 当作调用方身份，下列 op 中的 `device` 字段一律以它为准（请求体里给了也忽略）。

| op | body | 返回 | 说明 |
|---|---|---|---|
| `ingest` | `{ records }` | 同 `/v1/ingest`，处理 Android 退出标记时另带 `summary_exclusions: true` | `record.device` 必须等于调用方，`source` 与修正范围按 6.10.1 检查。Android 可附带退出标记，见 6.7。 |
| `delete` | `{ ids }`（1–100） | `{ deleted }` | `collect` 和 `view` 只删除本设备的记录，忽略已知属于其他设备的 id。中枢还没有的 id 留一个不含内容的墓碑，之后同 id 的记录到达时按重复处理。`admin` 可以删除任意已入库记录；远程设备删除其他设备的记录受 6.11.4 限额，删本设备记录不计入。所有路径走真删流程，连带删除目标的修正。 |
| `sync` | `{ cursor, summary_exclusions? }`（首次 0） | `{ changes, cursor, more, language }` | 中枢下发给这台设备的变更，按 `seq` 升序，每页最多 200 条；Android 用 `summary_exclusions: true` 接收退出整理标记；`language` 为中枢当前的 `"zh" \| "en"`，供旧手机兼容；新手机写单场总结用自己的应用语言；见 6.6 |
| `sync.ack` | `{ cursor, summary_exclusions? }` | `{ ok: true }` | 删除 `seq ≤ cursor` 的待下发变更。只有 Android 带 `summary_exclusions: true` 才确认并移除退出整理变更。 |
| `conversations` | `{ from, to, known_terms_hash?, device_local_summary? }`（毫秒，范围不超过 32 天） | `{ summary_max_points, summary_max_records?, known_terms?, conversations: [{ id, record_ids, start_ms, end_ms, title, summary, points, point_sources?, name_spellings? }] }` | 认证 Android 声明 `device_local_summary: true` 时仅取上限和可选专名，固定回 `conversations: []`。旧请求读取后台已有的副本。只返回已有总结且记录全属于调用方的场次；没写总结的场（太短、私密、已退出整理、还在等）不返回，手机照旧显示自己的原文。 |
| `conversations.put` | `{ summarizing, summaries: [{ id, record_ids, title, summary, points, point_sources?, record_revisions?, name_spellings? }] }`（`summaries` 最多 50 项，合计最多 25,000 个录音根 ID；title ≤ 80、summary ≤ 700、points 最多 7 条且每条 ≤ 200 字符，兼容中文与英文上限） | `{ summary_max_points, saved: [id], stale: [id], excluded_record_ids?: [id] }` | 手机每次同步都发真实的开关值；关闭时 `summaries: []`，包括以前写好的也暂停上传。开关用于订阅专名和兼容，与后台写作资格无关。每项是手机按 `conversations` 同一规则分出的一场；`record_ids` 和中枢分出的那一场完全一致、都属于调用方、不私密且未退出整理时才写进 `conversation_summaries`（`saved`），否则 `stale`，手机不再重发。若请求内有本设备已退出整理的录音原文，另回最多 200 个 `excluded_record_ids`，手机立即按 6.6 落库。普通 `stale` 不写退出标记。手机只在这一场的记录都已被中枢确认接收后才发。 |
| `audio.sync`、`audio.sync.ack`、`audio.embeddings`、`audio.skipped`（body 带 `conversation_ref`）、`audio.samples`、`audio.lines` | 同 5.4 对应接口 | 同 5.4 | `audio.lines` 对应本机 `POST /v1/audio/lines`（`{ conversation_ref, lines: [{ at, speaker_id, hidden }] }` → `{ stored }`）。Android 的 `audio.sync` 可带 `device_local_audio: true`，返回 §5.4 的显式清理形状。无声明或为 false 时返回完整旧形状。设备只可上传分给自己的样本；对话键不能属于其他设备；上传 `audio.lines` 前须已上传该对话的记录或声纹。本机登记的 Mac（`platform=mac`、`local_only=1`）与历史 `device="mac"` 共享音频归属、清理与分场身份，远端设备按各自 `device_id` 隔离。 |
| `leave` | `{}` | `{ deleted: true }` | 2026-12-05 起，手机断开连接时发一次，中枢按移除设备处理：已入库的记录保留，之后的请求一律 401，信箱随之删除。直连发不到就投进信箱；两边都不通时照常断开，由用户在电脑上移除。手机先发完排队的 `delete` 和共享删除再发 `leave`，`delete` 走了信箱时 `leave` 也只走信箱；送不出去时不断开，除非用户确认放弃这些删除。只接受 Android，其他平台返回 403；旧中枢不认识时返回 400。 |
| `collector.status` | `{ time, transcription: { pending, failed } \| null, outbox_bytes, outbox_dropped, outbox_degraded, hub_busy, queue_peak }` | `{ ok: true }` | 采集端每 60 秒或出错时上报本机健康状态；`time` 为带时区的 RFC 3339，`transcription` 为 `null` 表示录音关闭。中枢按 `device_id` 存进 `distill_state`（`collector_status:<device_id>`），状态接口优先读取已登记设备的上报（优先本机 Mac），无上报时回落到 `collector-status.json`。移除设备时清除其上报。 |

`android.audio` 与 `mac.audio` 记录的 `source_ref` 不能指向其他设备的对话（本机 Mac 与历史 `"mac"` 视为同一音频身份）。每次成功解开的请求都更新设备的 `last_seen`。

- 认证手机在本轮 `conversations` 声明 `device_local_summary: true` 时，中枢用 `summary_max_records` 声明一批总结可引用的录音根 ID 总数，当前为 25,000。手机按此上限组批。缺省按旧中枢的每场 500 条、每批 50 场处理，且首末条录音的开始时间之差不得超过 4 小时，以免旧中枢把完整场次判成过期。超限的一场完整留在手机待发，不占本批名额，不截断，也不阻塞后续场次。下次同步重新协商。信封字节上限不变。
- 后台在 `conversations` 和 `conversations.put` 的同步回复里用 `summary_max_points` 声明可接收的要点上限。手机记住当前配对后台最近一次声明的值，换配对或断开时清除。上传时同时截取要点和依据，最多发声明的条数且不超过 7 条，未收到声明时按 5 条。本机保存完整总结。（2026-12-07 Claude 决定，起因是旧后台按 5 条校验，会整批拒收新版手机的 6 到 7 条要点。）
- 已配对 Android 开着手机对话总结时，在常规 `conversations` 拉取中带 `known_terms_hash`。手机没有名单时传空字符串，有名单时对按原顺序用换行连接的词取 UTF-8 SHA-256 小写十六进制值。后台只给已通过 `conversations.put` 声明开启的 Android 返回有变化的 `known_terms: string[]`，空数组撤下已有名单。省略字段表示无需写入，旧后台和旧手机照常同步。直连和信箱用同一个回复格式，不增加同步频率。名单单独保存在手机加密库，不进信箱同步日志或诊断导出。关闭手机对话总结、断开或换配对时清除。
- 单场总结的可选 `point_sources` 由 `conversations.put` 上报、由 `conversations` 下发，并随 `GET /v1/conversations/:id` 和 `conversations.detail` 返回。它是与 `points: string[]` 按下标一一对应的数组，例：`"point_sources": [[{"record_id":"<原始记录 ID>","revision_id":"<正文版本 ID>","line_index":1}],[]]`。每条要点最多两个位置，空数组表示没有可用依据。无该字段且仍有效的旧总结可照常读取；旧客户端可忽略该字段。 后台把依据按总结 ID 存在 `conversation_point_sources`，和总结同一事务写入。覆盖或删除总结时撤下旧依据。
- `record_id` 指原始录音记录，`revision_id` 指引用时的当前正文版本（未修正时同原始记录 ID）。`line_index` 是正文按 LF 切开的零基行偏移，计入空行，与转写时间戳、整理后段落编号和模型行号独立。详情的 `records[].revision_id` 标明每条原文的当前正文版本；核对两个 ID，再取 `records[].body` 的对应行。同一秒多句或合并段中的各句可以分别定位。仍有效的总结中，无法定位的依据不高亮，要点照常显示。删除或正文修正则撤下受影响的整份总结，按下文的版本约定处理。

**可读版专名校对**（共用样例 `schema/fixtures/conversation-name-spelling.json`）。单场总结有常用专名时，读原转写的请求可附带模型字段 `name_spellings: [{ line, original, term }]`。行号与要点的 `lines` 同形，从 1 起。没有专名、模型不可用、私密或已退出整理时不要求该字段。长对话使用原有分块请求，合成请求仍只读摘要候选。可选字段缺失、类型不对或条目无效时，仍可使用正常返回的总结。每场最多处理 16 项，多余项略过，不为校对重试或增加模型调用。

- 目标词必须逐字等于发给该次模型的某个名单词，原字必须在对应行正文出现。两者只含 U+4E00–U+9FFF 的汉字，字数相同、逐字读音相同且原字不同。用 `swift scripts/generate-mandarin-readings.swift [--check]` 从 macOS 默认转拼音生成 `hub/src/data/mandarin-readings.tsv` 和完全相同的 Android asset。文件从 U+4E00 起每字一行，去四声标记，保留 ü 等元音差异，空行表示无读音。多音字只用表中默认读音。同行每个不重叠的出现都替换，重复建议合并，冲突建议按模型顺序保留先核对通过的一项。
- 上传或保存的 `name_spellings` 由核对通过的 `{ record_id, revision_id, line_index, start, end, term }` 构成。三个位置字段与 `point_sources` 一样。区间在去掉 LF 行中的钟点和说话人前缀后的正文内按 UTF-16 计，含起点、不含终点。后台接到手机上传时复核版本、行和读音，名单由实际写总结的设备核对。后台在同一事务按总结 ID 写入 `conversation_name_spellings`，旧写入者覆盖总结时触发撤下。手机随本机总结行保存。读时只应用到仍是同一版本的原句，撤下总结时一并撤下。校对不产生 `manual.correction`。

**单场总结的录制归属与版本**（合成样例 `schema/fixtures/device-local-conversation.json`）。后台只有在能逐根证明整场是在后台所在电脑录制时才排入单场模型任务，提交前在同一写入边界再验录制归属、成员、有效正文版本、私密和退出状态。设备名称或前缀、是否仍在设备表、模型开关、导入者身份均不能证明录制者。独立后台可以按合格原文整理多设备的一天；后台既有总结保留，缺作者的按未知处理。手机只读写本机 own，旧缓存 `mac_summaries` 不展示、不抵消待写、不转成 own。

新手机上传的每项带 `record_revisions`（对象，键为每个 `record_ids` 根 ID，值为写作时该根的最终正文版本 ID，未修正的值就是根 ID）。不论要点是否引用该根，都要覆盖；后台在保存事务里逐根比对，缺根、多根或版本过时不保存。旧手机省略字段仍按 v1 接收未修正的场次；有修正而不能证明所据版本时回 `stale`，不能让旧正文复活。`point_sources` 只定位少数依据，不是整场版本。修正到达时撤下受影响的旧副本；对已写好的旧格式 own 保留仍可用的场次，对有修正又无法验证版本的撤下重写。手机限于自己录制、模型已开且仍合资格的场次重新生成，保存和投递都复验版本。目标须已确认对应原文和所用修正。迟到的 saved/stale 只结算该目标该次送出的版本；新版结果仍可发。

**v1 混版**。两个能力都是本次只读请求的可选布尔字段，只有严格为 true 且调用方为 Android 才启用，直连与经信箱相同。旧服务明确因新属性拒绝只读请求时，保留原时间窗等参数，去掉新增属性按旧形状重试一次；鉴权失败、移除、网络故障继续走原处理。按实际响应消费显式清理、退出、要点上限和可用专名。

| 手机 | 后台 | 配对、清理、总结 |
|---|---|---|
| 新 | 新 | 回执可一次种入；按声明只给显式清理和总结上限/专名。手机用本机语言写，目标收到原文后可收总结。 |
| 新 | 旧 | 回执缺种子，走本机确认；忽略同步中的天数、声纹、代写、后台语言。缺上限上传最多 5 个要点，本机保留全部；缺词或缺总结 op 不妨碍本机写。旧后台仍可能代写，也无法核对逐根上传版本。 |
| 旧 | 新 | 旧请求仍有合法的 retention_days、voiceprint（可为 null）、sample_requests、purge_before、delete_conversations 和 sync.language；两种 conversations 操作保留原形。旧手机可能仍跟随策略、折叠本机行、读旧缓存；后台停止新增异机代写。 |
| 旧 | 旧 | 原 v1 行为，包括跟随电脑策略、按开关分工和旧首页。 |

同后台重配、换后台和迟到回执均按当前认证身份、后台公钥、设备和原文归属隔离。旧配对证明只沿用原撤回权限；不能用来上传或接收另一身份的总结。

**本机转写的拼写参考**。Mac 在精细或高精度档自动转写、手动重新转写时，可在本机 `GET /v1/audio/sync?device=mac` 增加 `local_terms=1`，或在同机专用的设备操作 `audio.sync` 中带 `local_terms: 1`。仅未冻结的本机 Mac 后台按原有可共享词规则返回可选的 `transcription_terms: string[]`，最多 24 个。旧端、远端设备和没有显式请求词表的同步不增加此字段。自动转写按快速模型的临时结果逐句筛词，手动重转按对应的原句筛词。取词失败按空列表处理，不影响删除与保留期同步。手机使用已有本机和已同步的词。档位和模型文件都留在录音设备，结果复用下述重听协议。

**录音重听（设备协议 v1）**。Mac 在 `audio.sync` 请求中带 `conversation_relisten: 1`，Android 在 `sync` 请求中带同一字段。后台以同名同值字段声明能力。旧请求和旧后台返回旧形状，手机未收到回显时只保留本机结果。录制设备调 `conversation.relisten.members { record_id }` 得到 `{ id, members, revision_id, eligible, body }`，沿用整场详情的分组，Android 只收到所属设备的原始转写成员。成员含根 ID、有效正文版本 ID、录音起止和可选有效发言时长。只有可结算的请求根带正文。Mac 本机兼容路径为 `GET /v1/audio/sync?device=mac&conversation_relisten=1` 及 `POST /v1/audio/conversation-relisten/members`。

- `conversation.relisten.set`（本机兼容路径 `POST /v1/audio/conversation-relisten`）请求为 `{ record_id, revision_id, batch_id, lines: [{ line_index, original_text, replacement? | collapsed:true }] }`。ID 为 ULID，行号按 LF 切开从零起，计入空行。`original_text` 是去钟点和说话人前缀的原句。同一行只能指定一种动作，每个版本整份结果原子替换，空数组清掉之前的结果。重复的批次 ID 仍确认成功，不恢复已替换的旧版本。成功回 `{ duplicate: boolean }`。
- 录制设备只可写自己的原始转写。Mac 沿用 `mac.audio` 的录音归属检查。Android 允许采集权限的设备写 `android.audio`，要求记录设备 ID 与请求中通过认证的设备 ID 一致。格式错返回 400，越权 403，当前版本或原句不符返回 409 和 `current_revision_id`（根已删除时为 null）。已有人工修正时跳过。私密录音沿用原有可见性，信箱不经手私密原文。直连与信箱使用同一套动作，信箱只转发加密信封。后台以可选小表保存结果和无正文批次回执，History 正文保留首轮转写。

### 6.6 下发变更

Android 可选发送 `sync.participant_aliases: 1`（即 `op:"sync"` 的请求字段），并使用 v1 的 `conversation.alias.set` 上报本机起名。支持时 `sync` 返回 `participant_aliases: 1` 和相应 `changes[]`。名字变更为 `{ seq, kind:"participant_alias", record_id, line_index, participant, name, alias_revision }`，只下发当前版本，手机核对本机录音归属、编号和现存根后落库。没有能力声明的后台不影响本机起名、改名或撤名。私密范围及其名字不经信箱下发。支持场内名字的手机在 `conversations.put` 各条带 `participant_alias_revisions`（根 ID 到该根涉及的名字版本列表），中枢核对后才保存。

- 待下发变更写入 `device_changes(seq INTEGER PRIMARY KEY AUTOINCREMENT, device TEXT NOT NULL, kind TEXT NOT NULL, record_id TEXT NOT NULL, source TEXT, source_ref TEXT, created_at TEXT NOT NULL)`。删除和修正与触发变更的写入在同一事务：
  - `delete`：删除一条 `device` 是已配对设备的记录（不论删除由谁发起，包括这台设备自己，回声无害）。删除可同步的修正时也向其原记录所属设备下发删除。
  - `correction`：入库一条 `manual.correction`，其 `corrects` 指向已配对设备的记录（不论修正来自 Mac 还是手机）。
  - `summary_exclusion`：支持该变更的 Android 同步时，中枢把已退出整理且属于这台设备的录音原文补进队列，既有库里的标记也会下发。仅含 `{ seq, kind: "summary_exclusion", id }`，`id` 是 `android.audio` 原文根 ID，不含正文和修正。中枢按设备记录确认，直到确认前都可重放。
- `sync` 的 `changes` 中，删除返回 `{ seq, kind: "delete", id, source, source_ref }`，修正返回 `{ seq, kind: "correction", record: RecordV1 }`。修正需仍可公开读取，`record` 不含中枢字段 `t_received`。`cursor` 推进到本页最后一条已扫描的变更，`more` 按队列判断，`changes` 为空时也可能需要继续翻页或确认。
- 手机收到 `delete`：删本地记录、它的修正和待发送条目，写本地墓碑；收到 `correction`：按原样存入本地库（同 id 已存在就跳过）。收到 `summary_exclusion` 时在本地加密库保存标记，并在同一事务撤下引用该原文的手机总结和中枢总结缓存。任一成员退出整理，整场不再交给手机模型；存结果前重新检查。原文、修正、权限和同步状态照旧。真删仍走 `delete`，删除标记并保留墓碑。处理完再 `sync.ack`。直连和中转信箱沿用同一套操作。
- 设备移除时删掉它全部待下发变更。
- 同一中枢重配后，通过 `audio_continuity` 核对原设备归属的 Android 可收到自己每条旧录音的退出整理和真删通知。真删只对已留存归属的录音墓碑补送。两种通知按新设备确认，回执丢失时可重放。`conversations.put` 的退出回执沿用相同核对。原记录仍归原设备。`delete` 和 `privacy.forget` 把这些原设备 ID 当作本机，可以删掉它们上传的记录及其全部修正，不占跨设备删除额度；读取、修正、上传总结和其他操作的权限仍按新设备和现有规则判断。手机对当前中枢有回执的记录（不论当时用哪个身份送达）在删除时都发 `delete`，由中枢判断能删哪些。首次配对密钥已丢失、或旧中枢移除时还未保留校验材料的录音，无法验证旧归属。

### 6.7 手机上传

- 本地加密库为每条记录维护发送状态：待发送 → 已确认（accepted 或 duplicate）/ 被拒（保留原因，设置页可见，不重试）。回执校验同“Mac 待发送记录”：计数之和等于批大小才更新状态，否则整批重试。每批最多 200 条、信封不超过 8 MiB。
- 手机仅能逐句修正本机录音的原文根。离线时在加密库写事务内核对后照常保存修正，沿用同一送达队列。收到版本冲突（409）后，该版本退出当前显示和整理，作为草稿供用户复核，此后不再上传到任何中枢。连接仍指向拒写的中枢时，等待现有下发流程带回新版本。断开或换电脑后，用户可按手机当前版本复核并再次保存。格式或权限拒绝（400、403）保留本机文字，连接页显示原因。编辑时保存发现该行或根已删除，手机复制用户输入并提示。已入库的草稿若在收到 409 后发现当前版本没有对应行，详情里暂时没有打开该草稿的入口。
- 手机的说话人修正走同一送达队列和同一冲突处理。收到 409 后该版本同样退出显示和整理，但不留草稿，用户在新版本上重新选说话人。电脑改的说话人随现有修正下发到拥有录音的手机，手机按同一规则核对后显示“已修正”和原说话人；核对不过时仍按整条修正显示。真删一个版本时，`conversation_speaker_correction.expected_revision_id` 和逐句修正一样算依赖。
- 真删一个版本时，沿原修正链和 `expected_revision_id` 递归删除所有依赖版本。每个被删版本都按现有流程撤下总结和缓存、下发删除并留下无内容的墓碑。剩余最新版本恢复生效。
- Android 换电脑配对前说明同步范围。按中枢身份分别确认本机转写的送达。新后台可补收手机里仍可同步的旧转写和本机修正。重发前检查原文和整条修正链，含私密版本的旧转写不向新后台重发。手机写的单场总结等对应转写在当前后台都确认后再发送，发送时复核私密状态和修正来源。旧版回执没有记下接收方。升级时沿用当前配对的待发队列。用户明确重新配对后，如果这台后台还没有独立回执，手机会重发仍可同步的转写，后台按原记录 ID 去重。收到新回执后，再换回这台后台时跳过这些记录。
- 手机断开配对后写入的修正跟随父记录的已知接收方，首次待发的新原文和修正一起归到新配对。另一台电脑有同一转写的私密版本时，当前后台仍可接收写给它的本机普通或私密修正，前提是它已确认收到这次修改所指的记录。后台按当前设备身份核验修改权限。重新配对取得新身份后，旧身份上传的原记录仍属于旧身份，只有删除可以跟过去（见上一节）。电脑拒绝这类修正时，手机保留本地文字，并在连接页显示原因。
- 手机重发已学到退出标记、仍可同步的录音时，在该条发送副本内写 `distill_excluded: true`，修正也带保护字段。中枢在认证的 Android 上传时识别该字段，原文和退出标记在同一事务写入。重复原文须核对内容和归属才合并标记。修正仍按原有权限校验，其原文必须已退出整理。旧中枢的记录校验会拒收带字段的记录，手机见不到支持该字段的回执时保留这些条目待发，其他记录照常同步。直连和信箱都保护原文，回执丢失后按原 ID 重试。手机首次学到某段的退出标记时，其他中枢已确认收到的同一段重新列为待发，下次连到那个中枢时带标记补发一次。用户在手机上让一段录音退出整理时，所有已确认收到它的中枢（含当前中枢）都这样补发一次。当前配对在送达记录启用前已收到的录音同样补发。字段只在上传使用。
- 手机上删的记录先进本地删除队列，经 `delete` 发出、成功后出队；本地墓碑阻止同一条再次上传。
- 触发：有新记录后 30 秒、打开应用、网络恢复，以及 WorkManager 每 15 分钟一次（要求有网络）。连不上就指数退避，最长 1 小时；手机可以攒几天数据。
- `android.audio` 的 `body` 按话轮顺序存放，每句一行 `[HH:MM:SS] 标签：文字`。钟点取该句在录音中的起点，使用手机本地时区在片段起点的偏移，该偏移也写入 `t_start`。标签以发布时为准，本人写「我」，其余写「对方 N」，N 是这场对话里的出场顺序；这场里不到 6 秒、又归不到已编号的人的声音写「对方」，不编号。手机认出“我”以后，别人的声音在这场对话结束后删掉，见 `docs/rules/audio.md`。中枢按 `t_start` 的日期和偏移还原每句话的时间，跨午夜的钟点算到次日。旧格式「对方 N：文字」仍用录音片段起点引用。中枢按同一设备的录音间隔成场，接收录制设备提交的总结（6.5）。
- `android.notification` 和 `android.usage` 仅保留对历史记录的兼容读取，不再新增；旧的 `android.notification` 只可搜索，不进时间线和整理。
- `android.notification` 的 `title` 是会话名，`body` 是「发送人：正文」或仅正文。中枢把它当作收到的聊天。整理时在前后各两分钟内按会话、发送人和正文比对 Mac 微信，手机预览可为足够长的正文前缀；命中时使用 Mac 记录，手机原文仍可搜索。通知有应用包名时仅微信参与比对，否则用其余条件判断。
- `android.usage` 只提供应用名和使用时段。

### 6.8 中转信箱（2026-11-23 用户确认方向，本节含中枢与设备端约定）

让设备在和 Mac 不在同一网络、或 Mac 合盖时也能上传，配对也不再要求同一网络。信箱只存放和转交 6.2 的加密信封，不解密、不参与处理；能直连时照旧直连。这是星形同步的第一步（见 `docs/rules/devices-sync.md`）。中枢以后下推整理结果、Mac 采集端拆开后接入，都复用本节的信箱。

#### 6.8.1 信箱服务和部署

- 信箱服务只有一套代码，放在仓库 `relay/`，有两种部署：
  - Cloudflare：Workers + SQLite 存储的 Durable Objects，免费档可用，一键部署。
  - Docker：Bun + SQLite 单进程，放在用户自己的服务器或 NAS 上。
- 公共信箱或自部署实例均运行同一套代码；用户可在设置中选择自定义地址或关闭。
- 自定义地址使用 HTTPS。`localhost` 和 `127.0.0.1` 也可使用 HTTP。

#### 6.8.2 空间、信箱和令牌

- **空间**：一个中枢在一个信箱服务上占一个空间，不用注册账号。中枢第一次连上时调用 `POST /v1/spaces` 自动开通，拿到空间编号和空间令牌。空间令牌只有中枢持有，存钥匙串 service `tacit`（兼容旧 `record-anything`）、account `relay-space-<空间编号>`，换信箱期间新旧空间各自持有令牌。空间令牌能在自己的空间里建删信箱、签发和吊销设备令牌，碰不到别的空间。
- 自部署时可以设环境变量 `TACIT_RELAY_CREATE_CODE`，开通空间必须带上这个码，陌生人就开不了；公共信箱不设码，按 6.8.4 限流。
- **信箱**：每台设备在空间里有两个信箱，上行 `up`（设备写，中枢读、删）和下行 `down`（中枢写，设备读、删）。信箱名是中枢生成的 16 字节随机数 base64url，不含 `device_id` 和设备名。每个配对邀请另有一对临时信箱 `pair-up`、`pair-down`，邀请作废、过期或经直连用完时删除。经信箱配对的回复要留到设备从 `pair-down` 取走并删除，最晚留到邀请过期。
- **设备令牌**：中枢为每台设备签发，只能写自己的 `up`、读删自己的 `down`。配对邀请的临时令牌只能写 `pair-up`、读删 `pair-down`，和邀请同时失效。
- 信箱服务只保存令牌的 SHA-256。

#### 6.8.3 信箱服务接口

除 `hello` 和开通空间外都要 `Authorization: Bearer <令牌>`。错误一律为明文 `{ "error" }`，不带底层细节：令牌无效 401，权限不够 403，超出限额 429 或 507。

| 方法 | 路径 | 权限 | 说明 |
|---|---|---|---|
| GET | `/v1/hello` | 无 | `{ "tacit_relay": 1, "limits": { space_bytes, message_bytes, retention_days } }` |
| POST | `/v1/spaces` | 无（自部署可要求开通码） | `{ code? }` → `{ space, token }` |
| DELETE | `/v1/spaces/:space` | 空间 | 删除空间及其全部信箱、消息和令牌 |
| POST | `/v1/spaces/:space/boxes` | 空间 | `{ boxes: [box] }`，建信箱，已存在不报错 |
| DELETE | `/v1/spaces/:space/boxes/:box` | 空间 | 删信箱及其全部消息 |
| POST | `/v1/spaces/:space/tokens` | 空间 | `{ write: [box], read: [box], expires_at? }` → `{ id, token }` |
| DELETE | `/v1/spaces/:space/tokens/:id` | 空间 | 吊销 |
| PUT | `/v1/spaces/:space/boxes/:box/messages/:id` | 写 | 请求体是 6.2 的信封 JSON；新建 201，同 id 已存在 200 且不覆盖 |
| GET | `/v1/spaces/:space/boxes/:box/messages?after=&limit=` | 读 | `{ messages: [{ id, size, cursor }], next }`，按到达顺序，`limit` ≤ 100 |
| GET | `/v1/spaces/:space/boxes/:box/messages/:id` | 读 | 原样返回信封 |
| DELETE | `/v1/spaces/:space/boxes/:box/messages/:id` | 读 | 删除一条 |
| GET | `/v1/spaces/:space/watch` | 空间 | 可选的 WebSocket，有新消息时推一条 `{ box }`，不带内容；连不上时中枢退回定时轮询 |

消息 `id` 是 16 字节随机数的 base64url：请求取信封明文里的 `nonce`，回复沿用它所回复的请求的 `id`。

#### 6.8.4 限额和防滥用

公共信箱的默认值如下，自部署可以在环境变量里改，`hello` 返回实际值：

- 每条消息不超过 1 MiB。设备端超过时拆成多批，所以经信箱时每批的记录数可能少于 6.7 的 200 条。
- 每个空间合计不超过 100 MiB，超出时拒收新消息（507），已有消息不动。
- 消息最多留 30 天，到期自动删除。空间连续 90 天没有中枢访问，整个删除。
- 每个空间每天最多 20000 次请求（429）。同一 IP 每天最多开通 3 个空间。
- 不能列出别的空间，没有公开读取的入口。所有读写都要令牌，所以信箱当不了公开网盘。

#### 6.8.5 经信箱的请求和回复

- 信封、加密、`op` 和回复格式都同 6.2、6.5，不改语义。设备把请求信封 PUT 到自己的 `up`。
- Mac 可以经信箱提交公开原文的逐句修正。`ingest` 和 `records.create` 经信箱返回逐句修正冲突时，`current_text` 为 null，仍提供 `current_revision_id`，批量回执的逐条冲突也是如此。已经投递的回复无法随原文撤回，设备用现有详情读取或下发流程取得新版本。
- 中枢逐条取出，先核对信封里的 `device` 与信箱所属设备一致（配对信箱要求 `null`），解开后核对消息 `id` 等于明文 `nonce`。不一致的直接删除、不处理。处理完把加密回复 PUT 到这台设备的 `down`（`id` 同请求，AAD 同 6.2，为请求的 `nonce`），回复写成功后再删请求。
- 直连时以明文返回的错误（400、401、413）在信箱路径下不回复，删除请求并计入状态页的“无法处理”。
- 防重放：经信箱的请求 `ts` 可以早于中枢时钟最多 30 天、晚于最多 10 分钟。中枢按设备持久保存 `nonce`（`device_nonces(device, nonce, seen_at)`，保留 31 天，配对用独立命名空间）。见过的请求只删除。直连也用这张表，时间窗仍是 10 分钟。
- 经信箱同步执行的操作在同一数据库事务里写入编号、操作结果和待发送回执。6.10.4 经共享路由执行的异步操作先在事务里登记编号和占位回执，完成后更新回执。若中枢在结果落盘前退出，重取返回 409「上次操作结果未确认，请刷新状态后再试」。操作不会自动重做。音频样本和模型调用详情只记录请求指纹，投递失败时在权限检查后重新读取。回执留在加密数据库中，确认上行已删后清除。
- 中枢取信：`watch` 连着时收到通知就取；连不上时醒着每 60 秒轮询一轮；启动和从睡眠醒来时立即取一轮。
- 中枢状态和信箱设置返回地址、最近确认的连接状态、最近取信时间、各设备上行待取条数及无法处理的条数。信箱服务没有总用量查询，中枢定期按已知信箱中可列出的消息大小汇总已用字节数。用量和待取条数反映最近一次扫描，首次扫描前为空。

#### 6.8.6 设备端

- 先按 6.3 的顺序直连，任何地址 `hello` 成功就走直连；都不通且有信箱配置时才走信箱。
- 经信箱发出的批次在 6.7 的状态里多一个“已投递”：已投递的不重复发送，收到回复后按 6.7 更新。24 小时没有回复，或回复为 5xx，就重新打包（新 `nonce`）再发。信箱返回 429、507 时按 6.7 退避。
- 直连发送时，跳过还在信箱里等回复的记录，也跳过它们的修正（含多层修正和逐句修正），等原文的回执到了再发：直连的修正会比信箱里的原文先到，中枢会当成在修正一条已删除的记录（2026-12-11）。删除同样等原文的回执。
- 每个发送周期先读一次 `down`。`down` 里每条消息都按 6.2 的回复方式加密，AAD 就是消息 `id`：对上未完成请求的按回复处理；对不上的解开后是 `relay.moved` 就换配置，其余删除。处理完都删除。
- `sync`、`audio.sync` 这类拉取，每个发送周期各最多一个未完成的请求。
- 信箱返回 401 或 403 时停用信箱，页首按“未连接”提示；下次直连成功时会取到新配置。

#### 6.8.7 配置、换信箱、配对和移除

- Mac 和 Windows 管理员在「设置 › 设备 › 中转信箱」选择官方 Tacit Sync 或自建 Tacit Sync，也可关闭。只有自建需要填写地址和可选的开通码。空间令牌受本机密钥保护，界面不回显。
- 本机管理接口使用管理令牌。`GET /v1/settings/relay` 返回信箱概况和退役中的空间。`PUT /v1/settings/relay` 接受 `{mode:"off"}`、`{mode:"sync"}` 或 `{mode:"sync",url,code?}`。官方地址不接受开通码。旧的 `mode:"custom"` 写入请求返回 400。`POST /v1/settings/relay/test` 接受 `{url}`，只检查 `hello` 中的信箱和同步能力。管理接口不返回任何信箱令牌。
- 新 `op` `relay`（直连和信箱都可用）：body `{}` → `{ relay: { url, space, up, down, token, sync?: true } | null }`。设备每次直连成功后调用一次，配置变了就替换本地保存的配置。设备令牌和私钥一样用 Keystore 加密保存。
- **换信箱不用重新配对**：中枢在新信箱开通空间、为每台设备建信箱和令牌，再往每台设备旧的 `down` 里放一条加密的 `relay.moved` 消息（加密方式同 6.2 的回复，明文 `{ "kind": "relay.moved", "relay": {…} }`），设备读到就换成新配置。旧空间保留 7 天再删，期间中枢两边都取信。选“关闭”时同样通知，消息里的 `relay` 为 `null`。如果通知投递失败，中枢在退役期内重试。空间到期停止取信，信箱暂时离线时连上后补删，再移除钥匙串条目。
- 配对邀请 JSON 增加可选字段 `relay: { url, space, up, down, token }`，指向临时配对信箱和临时令牌。设备先试 `addrs` 直连；都不通，就把 `pair` 请求投进 `pair-up`，在 `pair-down` 等回复（`id` 规则同 6.8.3）。中枢在邀请有效期内取 `pair-up`。已有信箱时，配对成功的回复 body 增加 `relay` 字段，直接给出这台设备的正式信箱和令牌。首次配对后后台异步开通，设备通过直连的 `relay` 操作取得正式配置。
- 移除设备：吊销它的令牌，删掉它的 `up`、`down`。信箱服务连不上时记为待吊销，连上后补做；在此之前中枢已不认这台设备，上行信箱不再执行请求。清理时连同其中的消息一起删除。

#### 6.8.8 信箱看得到什么，运营方留什么

- 看得到：空间和信箱编号、消息大小和到达时间、访问 IP、信封里明文的 `device`（中枢分配的随机编号）。看不到记录内容、条数、设备名和用户是谁。
- 消息的时间和大小能透露大概什么时候在说话。v1 不做填充或延迟。
- HPKE 用的是长期密钥，没有前向保密：设备或中枢私钥将来泄露时，还留在信箱里的旧消息可以被解开。所以消息处理完立即删除，到期也自动清除。
- 公共信箱不收集遥测，只保留限额要用的计数。IP 只在当天的开通限流里使用，不落长期存储。Cloudflare 平台自身的日志不归项目控制，在文档里写明。
- 公共信箱停服或连不上时，设备照旧在本地排队，能直连时照常同步。

#### 6.8.9 以后再做

- 存储型信箱（WebDAV、S3 兼容）：按目录放同样的上下行信箱，排在最后。通用存储一般不能按设备限权，被移除的设备伪造不了数据，但还能乱删或塞满信箱，所以移除时要提示用户更换存储密码。
- 中枢下推整理结果（星形第二步）复用 `down`，协议草案见 6.9。
- Mac 采集端和中枢拆开后，Mac 也作为一台设备走本节，本机快路及剩余迁移见 6.10，权限分级与独立部署见 6.11。

#### 6.8.10 主电脑离线时的临时文字副本（Tacit Sync 1）

**默认服务**。首次成功配对手机或其他电脑后，中枢异步开通官方实例 `https://sync.tacit.jinso.top`。单机、本机登记、AI 工具和配对邀请不会触发开通。已配对且仍在使用旧普通信箱的组自动换到官方，保留配对，按 6.8.7 交接。原来直连、手动关闭或已使用自建 Tacit Sync 的组保持原选择。自动开通失败时保留现有路径，设置状态附带 `sync_pending: true`，后台重试。手动关闭也会取消待开通状态。

**切换**。管理员可以改用支持同步的自建服务。先检查地址和 `GET /v1/hello` 返回的 `tacit_relay: 1, tacit_sync: 1`，不通过不换空间。成功后读取设置仍返回 `mode: "custom", url, sync: true`。同一同步地址重复保存沿用原空间。设备仅在中枢认证的正式配置中收到 `sync === true` 后启用临时副本，不补传此前的转写。退出时先撤销旧授权，旧信箱按 6.8.7 处理在途回复。

**授权**。以下路径都相对 `/v1/spaces/{space}`。空间令牌独占 `PUT /sync/grants`，传 `{epoch,generation,expires,members:[{box,token_id,send,grant}]}`。每个成员绑定唯一长期设备令牌和它的下行箱。只有 Android 可以发送，只有已配对的非本机 Mac 和 Windows 管理电脑可以收。授权序号 epoch 单调递增，generation 为随机 16 字节 base64url，expires 为毫秒时间。中枢按签发时间加七天再扣除设备协议允许的十分钟时差。设备只接受剩余时间大于零且不超过七天的授权。中枢向各设备分别发送 6.2 的认证加密回复，以 generation 作 nonce。明文为 `{kind:"sync.grant",space,epoch,generation,device,box,expires,peers:[{device,box,key}]}`，只给对端下行箱和配对公钥。换成员、权限修订、投影重置或紧急撤回都会更换授权并丢弃未读临时副本。快到期时中枢重新签发。旧代失效，普通上行不受影响。

Android 收到来源、设备绑定、代次和收件人均已核验的授权时，若剩余时间超出七天但超出量在十分钟内，保留待发任务，等下轮同步重新核验。这期间不使用该授权发送。已过期、已撤销或超过时差范围的授权仍按失效处理。

**投递**。仅对启用后的本机新转写建立随机 16 字节 slot。恢复、旧队列、历史重发、被删除锁定的内容、本机独占和私密链不走这条路。首次 `PUT /sync` 提交 `{generation,slot,rev:1,deleted:false,up:{id,envelope},copies:[{to,envelope}]}`，up 为同一次普通入库请求，id 为请求 nonce。原子写入上行及所有当前收件人，失败全部回滚。后续更正使用同一 slot、更大 rev，不带 up。撤回使用 `DELETE /sync`，带同结构 JSON、`deleted:true`，单份信封不超过 1024 字节。即使撤回先到也保留无正文终态，拒绝迟到的首次投递。撤回与更正仍按已有通道单独交给中枢。同步服务应答只表示已暂存。

每份副本用手机配对私钥和对应管理电脑公钥，按 6.2 回复信封的 HPKE 认证模式加密，AAD 为 slot。认证的明文为 `{kind:"sync.text",space,generation,from,to,slot,rev,deleted,record}`。接收端逐项核对内外层和当前有效授权。from、to 均为下行箱。record 仅含 `id,version_id,device,source:"android.audio",kind:"event",sensitivity:"normal",title,body,t_start,t_end?`，撤回仅含根 id。无原声、上下文、声纹、模型配置或凭证。服务可见箱号、收件关系、随机槽位、版本、撤回标记、投递时间和大小，以及普通上行原有的随机设备编号。服务没有搜索接口。

**领取**。设备令牌 `GET /sync` 取 `{epoch,generation,grant,messages:[{from,slot,rev,deleted,envelope}]}`。可带 `?wait=20&generation=…` 等待变化。优先撤回，每页最多 64 项。桌面验证、加密落盘后 `POST /sync/ack` 发送 `{generation,items:[{from,slot,rev}]}`。仅释放本人该版本密文，旧回执不影响新版本。中枢的正式请求和回执独立。401/403 表示当前同步授权不可用，409 表示代际或版本不符。同步授权失效不应阻止领取普通信箱的换址通知。确认后只留去重和撤回所需的短期元数据。每代每空间最多一万个槽位，槽位和收件电脑数的乘积不超过两万，普通密文与信箱共用空间配额。设备离线不能立即获知撤回，授权到期后临时文字不可再读。共用样例见 `schema/fixtures/sync-text.json`。

**收件通知**。管理电脑在 `GET /sync` 带 `X-Tacit-Sync-Watch: 1`。支持通知的服务在没有消息时立即返回带 `watch: true` 的空页。电脑核验授权后，用同一设备令牌升级 `GET /sync/watch?generation=…` 为 WebSocket。令牌只放在 Authorization 头。仅允许当前授权的收件方订阅，与中枢的 `/watch` 分开。若代次改变或已有消息等候，首帧就是 `sync`。否则先发 `ready`，等写入、撤回或授权变更时发 `sync`。通知不含正文、箱号或记录编号，不能充当签收或撤权凭据。

收到提示、连接断开或本机等待满 5 分钟后，重新通过 HTTP 核验授权和待收消息。空闲时不发送应用层心跳。连接失败后 5 分钟内不再协商通知，沿用 20 秒长轮询和原有限流退避。未协商通知的设备和服务仍按原协议收件。样例见 `schema/fixtures/sync-text.json` 的 `watch`。

### 6.9 中枢下推整理结果（中枢与 Mac 查看端读路径已接入）

中枢按星形同步将整理结果下推给有查看权限的设备，第一个使用方是 Mac 查看窗口；查看窗口不再直接调用中枢的本机管理读接口，离线时也能浏览已同步的整理结果与小组件，完整详情按需取，远端管理电脑按 6.12.6、Android 按 6.9.6 直连补齐授权文字。本节复用 6.2 加密信封与 6.8 中转信箱。

#### 6.9.1 下推范围与私密过滤

本机管理接口 `POST /v1/settings/devices/pairing` 可签发 `{ "role": "view" }` 或 `{ "role": "admin" }` 的 Mac 邀请。中枢只给 `devices.role IN ('view','admin')` 的设备推送整理结果。查看和管理设备仍可采集自己的记录。权限矩阵、旧邀请入参的兼容和降权重置见 6.11。

以下五类投影只含整理结果，由中枢写入，设备端只读缓存。授权历史用独立字段和游标。

| 实体 `kind` | 标识 `id` | 下推字段 | 用途 |
|---|---|---|---|
| `day` | `YYYY-MM-DD`（中枢本地自然日） | `date`、可选 `day_start` / `day_end`（带时区的 RFC 3339 半开区间 `[day_start, day_end)`，无可靠边界信息的旧历史数据可缺省）、`brief`、`detail: { summary, cutoff, items, omitted_count, omitted_record_ids }`（没有整理结果时为 `null`）、`needs_regen`、`failed`、`updated_at`；`items` 和 `drafts` 的每项带可选 `devices`；草稿范围见下 | 时间线简约档、当天概述、桌面小组件 |
| `project` | 项目 ID | `id`、`name`、`confirmed`、`keys: { repos, hosts, chats, remotes? }`、`brief`、`detail`、`salience`、`last_ms`、`thread_count`、`needs_regen`、`updated_at`、`facts`（有效非私密） | 侧栏项目列表、项目页一句话概况 |
| `thread` | 事项 ID | `id`、`project_id`、`status`、`domain`、`title`、`brief`、`detail`、`first_ms`、`last_ms`、`active_minutes`、`sessions`、`needs_regen`、`updated_at`、`facts`（有效非私密） | 项目页与“这件事的经过”、事实纠错入口 |
| `project_context` | 项目 ID | `project_id`、`name`、`keys`、`ignored_repos`、`text`、`tokens_est`、`thread_ids`、`threads`（含最新 2 条有效未决，同 4.5 `GET /v1/projects/:id/context`）、`computed_at`、`needs_regen` | 项目页“正在推进的事” |
| `now` | 固定 `"current"` | `brief`、`detail`、`updated_at`、`feedback`（同 `/v1/now`） | 0.16.0 前的 Mac 菜单栏面板“此刻”；新版面板改读当天的 `day`，取最新一段 |

**私密内容不推（硬边界）**：

- 任何 `sensitivity = "private"`（或其最新 `manual.correction` 为 `private`）的原始记录及其派生物均不得进入下推载荷。
- `day`：下推前复核段成员、引用和润色使用过的记录。自由文本不能按引用拆开，存在私密或缺失依据时整段撤下。概述要求输入均可下推。旧回顾没有逐段模型输入时，以整次回顾的已知输入为准。只下推非私密的未入时间线记录：计数 `omitted_count` 和 ID 列表 `omitted_record_ids`（只有 ID，不含正文）。
- `thread` 与 `project`：全私密事项或没有可核验公开依据的事项只发撤下变更。混合事项保留中性标题与证据全部公开的有效事实，撤下摘要、详细版与覆盖私密记录的时长等字段。含此类事项的项目也撤下自由文本，已确认的项目可保留用户确认的项目元数据。
- `project_context`：沿用 4.6 的预算和排序，排除生活事项和无法公开整段文字的事项。不下发被移除项目的路径。中枢缓存查看端的事项摘要，依赖变动在同事务中清除缓存。Agent 设备直连拉取时实时附上可用 `agent.get` 读取的待整理依据。
- 桌面项目页的“有更新的原话”使用实时 `project.evidence`，列表与按需原文都不进离线投影和原文 LRU。中枢无法确认时收起入口，已同步的项目与事项摘要照常可读。实时读取不调用模型，也不使用或改变 Agent 的预算。
- `now`：仅用通过上述检查的近期事项重建，沿用本机接口的状态反馈。
- `day.drafts`：中枢本地今天带当天草稿；普通入库合并节流，首批等 30 秒，连续变化至少相隔 5 分钟。润色完成、删除和修正立即发出。收到往日补写时立即更新那一天；有整理结果的往日及更早日期沿用只带未整理补写的规则。最近 29 个往日中，没有保存整理结果的日期按本机时间线的规则生成基本草稿，每段带 `late: true`，每个日期最多 30 个普通草稿，专注块另计。已整理的往日也会随投影带上专注块，最近 29 个往日的新骨架记录随普通草稿批次刷新。入库时随普通草稿批次安排更新；升级后从现有变更游标补发，首次同步沿用请求的日期窗口。每页最多为 4 个此类往日实时切段（中转信箱主动推送每次最多 1 个，其余由手机按提示自己拉取），后续日期随 `more` 翻页，继续适用原有体积上限。下推前复核原文公开性，撤下包含已删除或已退出整理记录的往日基本草稿；从事项标记为「不属于这里」的记录只离开那件事，仍留在时间线上，与本机时间线一致。中枢换时区后，窗口内没有整理结果的往日全部按新时区重新下推。
- `day` 跨时区展示：下推实体仍以中枢自然日 `YYYY-MM-DD` 为键，可附 `day_start` / `day_end`；新客户端结合绝对时刻与必要的邻日 `day` 投影按查看设备本地自然日归日并保留中枢 `date`、段 `id`、`t_start` 和完整 `record_ids` 用于写入操作，当天概述与 4.5 规则一致。

#### 6.9.2 增量游标与存储结构

中枢使用全局单调递增的变更索引表（仅存元数据，**不复制正文**），参考 6.6 `device_changes` 的指针设计并按实体去重合并：

```sql
-- user_version 15
CREATE TABLE projection_changes (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL CHECK(kind IN ('day','project','thread','project_context','now','record_gone')),
  entity_id TEXT NOT NULL,
  op TEXT NOT NULL CHECK(op IN ('upsert','delete')),
  rev INTEGER GENERATED ALWAYS AS (seq) VIRTUAL,
  urgent INTEGER NOT NULL DEFAULT 0,   -- 1：删除或隐私撤回，需优先投递
  urgent_seq INTEGER NOT NULL DEFAULT 0, -- 普通更新合并后保留上一次撤回的序号
  created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX projection_changes_entity ON projection_changes(kind, entity_id);

-- 预计算的项目进展缓存（位于加密 history.db 内，删除原始记录同事务清理）
CREATE TABLE project_context_cache (
  project_id TEXT PRIMARY KEY,
  payload TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
```

- `devices` 表增加 `projection_cursor INTEGER NOT NULL DEFAULT 0` 与 `projection_epoch INTEGER NOT NULL DEFAULT 0`。
- `distill_state` 维护 `projection_epoch`（整数，初值 1）。清理过旧变更窗口时递增 `projection_epoch`。手工换回旧库或重建全量整理后，在恢复设备服务前用 `bun hub/src/cli.ts projection reset` 切换到新世代；中枢重连已登记的信箱时清空查看设备的旧下行消息。
- **合并写规则**：写入同一 `(kind, entity_id)` 的新变更时，由数据库触发器在来源写入事务内合并为新行版本，分配更大 `seq`。离线多日的设备只拿到该实体的最新状态，不重放历史中间态；若是删除或撤回，替换为墓碑或按当前记录重新序列化成安全版本，尚未拉取的设备只能读取更新后的状态。
- 段改写存进 `distill_state` 的 `timeline_corrections:<中枢所属日>`。旧正式段改写继续读取 `{ record_ids, description, revision }`。草稿改写另存段发生时刻 `t_start`、`t_end` 和当时的成员，和旧条目共用依赖索引。改写按日页当前切段结果覆盖正式段 `description` 或草稿 `excerpt`。同一活动补进成员、草稿转正或换时区后，原成员和发生时刻仍能唯一对应时保留，多个适用改写按修订号择新。无法唯一对应时保留改写，列表暂不展示。其依赖被真删、退出整理或变为私密时撤下改写。
- **拉取与确认操作（新增设备 `op`）**：

| op | body | 返回 | 说明 |
|---|---|---|---|
| `projection.pull` | `{ cursor, epoch?, limit?, window_days? }` | `{ epoch, reset, changes, cursor, more, server_time }` | `cursor` 非负整数（首次 0）；`limit` 1–200（默认 50）；`cursor>0` 时必须附带上一次返回的 `epoch`。`window_days` 仅在 `cursor=0` 选定，默认 90（1–365），设备后续翻页沿用该次冷启动窗口。单次响应明文体积上限：直连 4 MiB、经信箱 640 KiB（留出 HPKE 与 base64url 开销，低于 6.8.4 的 1 MiB 限额），按实体分页，尚有后页时置 `more: true`。单实体超过上限时先缩减可选详情、草稿或事实，并标 `truncated: true`；仍无法传输则发带该标记的撤下项以保证游标能继续推进 |
| `projection.ack` | `{ epoch, cursor }` | `{ ok: true }` | 设备将本批变更落盘并刷新小组件后再确认；中枢更新该设备的 `projection_cursor` 与 `projection_epoch` |

- `changes` 每项格式：
  - 更新：`{ "seq": 1042, "op": "upsert", "kind": "day", "id": "2026-11-23", "rev": 1042, "data": { … } }`
  - 删除/撤回：`{ "seq": 1043, "op": "delete", "kind": "day", "id": "2026-11-23", "rev": 1043 }`
  - 原文删除广播：`{ "seq": 1044, "op": "delete", "kind": "record_gone", "id": "01JC8K2M4N6P8Q0R2S4T6V8W0X", "rev": 1044 }`
- 当请求的 `epoch` 与中枢当前 `projection_epoch` 不一致，或非零 `cursor` 落在保留窗口之外时，返回 `{ epoch, reset: true, changes: [], cursor: 0, more: true, server_time }`；设备必须先清空本地缓存再以新 `epoch` 和 `cursor: 0` 重拉。
- **变更表清理**：所有已配对查看/管理/Agent 设备的最小已确认 `projection_cursor` 之前的 `record_gone` 与 `op='delete'` 墓碑行，保留满 30 天后可清理，并在 `distill_state` 记录 `projection_floor_seq`；任何设备带着 `0 < cursor < projection_floor_seq` 拉取时直接触发 `reset: true`，确保删除事件不会被跳过。

#### 6.9.3 原文按需读取

用户点开某段查看原始记录、切到详细档（全天记录与泳道）或主动搜索历史时，通过设备协议按需向中枢读取：

| op | body | 返回 | 说明 |
|---|---|---|---|
| `records.get` | `{ ids, include_corrections?, include_private?, cursor? }` | `{ records, missing, next_cursor? }` | `ids` 为 1–50 个 ULID；单条长正文复用 2026-11-13 码点分页（单页 ≤ 38000 字符），经信箱时总响应 ≤ 640 KiB。`include_private` 默认 `false`，为 `false` 时私密项只返回 ID 和 `redacted_private: true` |
| `records.list` | `{ from?, to?, device?, source?, q?, limit?, cursor?, body?, include_private? }` | 同 `GET /v1/records` | 详细档与原文搜索用；不含无权限查看的私密记录正文 |
| `records.sources` | `{ from, to, include_private? }` | 同 `GET /v1/records/sources?from=…&to=…` | 返回日期范围内可检索记录的来源，沿用原文权限，包含已出现的插件来源 |
| `records.quote` | `{ record_id, version_id, start, end, project_id? }` | 同 `GET /v1/records/:id/quote` | 当前可读的公开版本，按 UTF-16 起止位置核对原句及出处；项目待整理入口另核对项目归属 |
| `quote-marks.list`、`quote-marks.get` | 筛选字段或 `{ id }` | 同对应的 HTTP 读取 | 查看及管理设备可在线读取。重点只保存定位，打开结果重新读取指定版本。 |
| `quote-marks.selection`、`quote-marks.set` | 原记录、版本及选区，写入另带 `marked` | 读取返回 `{ marked, can_mark }`，写入返回 `{ marked }` | 仅管理设备可写。选中版本或原记录被删除、变为私密时撤下标记，旧链接随即失效。 |
| `records.agent-reads` | `{ record_id, cursor?, limit? }` | 同 `GET /v1/records/:id/agent-reads` | 仅管理员，按时间分页返回工具、时间和读取类型。只列实际返回这条记录的搜索结果和请求原文的读取 |
| `decision.history`、`decision.history.get` | `{ thread_id }`；详情另传 `fact_id`，续读时传 `record_id, offset` | 同 `GET /v1/threads/:id/decision-history[/:fact_id]` | 只读同项目明确替代的直接上一版和公开依据，每次读取重新核对 |
| `history.segments` | `{ from, to, device?, include_private? }` | 同 `GET /v1/history/segments` | 详细档时间轴泳道与按小时列表 |
| `conversations.detail` | `{ record_id, include_private?, detail_pages?, cursor? }` | 同 `GET /v1/conversations/:id`，超限且支持分页时改回 `{ detail_page }` | 展开一场录音的总结、可读段与有效版本原文，可读段的可选逐句 `sources` 与校对标记 `spellings` 同 §4.5 |
| `timeline.query` | `{ project_id?, thread_id?, q?, before?, limit? }` | 同 `GET /v1/timeline` | 项目页“加载更早”或超出本地 90 天窗口的历史段 |
| `timeline.locate` | `{ record_id }` | 同 `GET /v1/timeline/record/:id` | 搜索结果定位到时间线段 |
| `project.evidence` | `{ project_id }` | 同 `GET /v1/projects/:id/pending-evidence` | Mac / Windows 项目页实时读取待整理的公开原文入口 |
| `project.evidence.get` | `{ project_id, record_id, cursor? }` | 同 `records.get` 的码点分页 | 点开时及续页前复核记录仍在实时列表中；缺失、退出列表或转私密返回 404，只返回公开版本 |

- `records.get` 同一个 ID 可能跨页重复出现，`body_range: { start, end, total }` 按 Unicode 码点计算。要求带修正时，后续条目可只含原 ID 和 `corrections` 数组；同一修正也可分页。翻页过程中遇到撤下、修正或屏幕正文过期，旧游标返回 409 并从头读。私密项只给请求中的 ID 和 `redacted_private: true`。`records.get`、`records.list`、`history.segments` 和 `conversations.detail` 只有管理设备能在直连或本机快路指定 `include_private: true`。查看设备显式请求或经信箱显式请求都返回 403。允许的请求在内存中读取原文，私密内容不进入投影、回执或缓存表。
- `records.list` 默认在过滤与搜索阶段排除有效版本为私密的记录，按原接口游标、响应体积分页。单条正文超出该传输模式上限时标 `body_truncated`，可用 `records.get` 续读正文。此时带 `q` 且请求正文的搜索，在正文有命中且空间放得下时附上 `search_snippet: { before, match, after }`，沿用同一可见性筛选。默认情况下，混合私密的一整场录音详情返回 404，经授权指定 `include_private: true` 后可读取整场。分段与查询接口如单组不可分页且超出响应体积，返回 413，可缩小日期范围或改用逐条读取。
- `conversations.detail` 仅在客户端声明 `detail_pages: true` 且完整回复放不下时分页。旧请求仍在超限时返回 413。对详情对象的 UTF-8 JSON 做原始 DEFLATE 压缩，`detail_page: { offset, total, raw_bytes, sha256, data }` 中的 `offset`、`total` 是压缩后的字节偏移和总长，`raw_bytes` 是原长度，`sha256` 是完整压缩结果的小写十六进制散列，`data` 是当前分片的标准 Base64。续读保持原参数，附 `cursor: { offset, sha256 }`，偏移取已收压缩字节数。每页重新核对权限和全场版本。版本变化返回 409，丢弃已收分片后从头读。撤权、隐藏、删除和格式错误时不展示残缺内容。原文和压缩结果各不超过 50 MiB，客户端最多接收 128 页，校验偏移、长度和散列后才在内存解压并读取。
- 每次打开谈话都发起新的读取。直连切换到信箱时只请求公开内容，续页保留原游标。信箱重投 `conversations.detail` 时，回执只用于核对请求身份，不复用旧详情或分片。即使旧中枢留下了完整回复，也要按当前权限和内容重读。
- 仅经信箱可达时，客户端照常发往 `up` 并在 `down` 等回复（超时 20 秒），界面显示加载态；断网时先用已有的授权缓存，无缓存才提示“当前离线，无法读取原文”。

Mac 的整场可读段应用重听替换和收起。替换文字沿用同一句的原文坐标，`sources` 的可读区间按新文字重算，收起的句子仍留在 `records[].body` 中。名字和人工修正沿用各自的现有优先级。

`records.get` 返回 Mac 录音的有效版本时，可带 `relisten: { revision_id, lines: [{ line_index, replacement } | { line_index, collapsed: true }] }`。行号以完整版本按 LF 分行从零起算，和 `body_range` 的码点范围独立。一条重听结果随包含该原句起点的正文页返回，单条结果超过单页预算时仍可读取正文。翻页中换重听批次返回 409 并从第一页重读。安卓把同一有效版本分页中的结果拼起来，先应用替换和收起再组段，原文继续用 `body`。旧客户端可忽略可选字段，旧后台未携带时沿用现有组段。

重听结果跟随原文可见性。只转私密且正文相同时，获准读取私密正文的设备继续看到结果，其他读者收到原有的私密标记。退出总结仍能读和提交重听结果。单场总结、搜索、MCP 查询和导出与导入继续读取首轮 History 及既有修正，重听结果不随之导出或导入。共用应用样例见 `schema/fixtures/conversation-language.json` 的 `relisten_application`。

管理设备发起段改写或删除时，从可见日页取整段快照，原文可继续按上述权限与分页机制查看。按需读到的一页 ID 不能代替日页上的完整成员。`devices` 只用于展示来源。

#### 6.9.4 删除和修正的失效链路

满足 `AGENTS.md` “删除就是真删”“删除原始记录后立即撤下受影响的旧摘要、详细版和‘此刻’缓存”的约束：

1. **中枢写入同事务**：`db.deleteMany`、`db.ingest`（收到 `manual.correction`）、`store.removeProject`、`store.detachFact`、`correctTimelineSegment`、`deleteTimelineSegment` 在现有撤下逻辑的同一数据库事务内：
   - 立即清理受影响的 `project_context_cache` 行；
   - 真删录音根或正文版本时同事务级联删除对应重听结果和批次回执。有效正文发生改动时撤下该根的重听文字，保留无正文的重试回执。正文相同的转私密和退出总结沿用重听结果，读取按有效版本权限过滤。
   - 在 `projection_changes` 中为每个受影响的 `day`、`thread`、`project`、`project_context`、`now` 写入 `op='delete'`（已撤下待重整或已删除）或无被删内容的最新 `op='upsert'`，并标记 `urgent = 1`；
   - 跨日原文涉及的已下推草稿一起撤下或重算，包括邻日尚无 `days.detail` 的情形。单独改写或撤下草稿改写也会刷新受影响的邻日投影。
   - 为每条被删原始记录和因修正需要清除缓存的原文版本写入 `(kind='record_gone', entity_id=record_id, op='delete', urgent=1)`；
   - 删除 `relay_receipts`（排除 `pair_reply`），用紧急序号标记已投递但仍可能留在信箱 `down` 的旧投影推送和原文读取回执，重连时优先清除。
2. **即时触达**：
   - 直连/本机快路：中枢立即通过推送事件通道（6.9.5）发出 `{ seq, urgent: true }`，在线查看端 1 秒内拉取并清除。
   - 中转信箱：中枢优先 `DELETE` 该设备 `down` 中旧推送和可能含旧正文的读取回执，再投入一条不含正文的 `projection.invalidate`。客户端按列表清除缓存后，以原拉取游标续拉。若失效项无法装入一封信，改发 `projection.reset`。
3. **设备端立即清除**：
   - 查看端本地加密缓存开启 `PRAGMA secure_delete = ON`，收到 `op='delete'` 或 `record_gone` 后在同一事务内删除对应缓存行、清掉内存中的原文 LRU、立即重算或删除桌面小组件快照；处理完成后发 `projection.ack`。撤回到达前发出、之后才收到回复的读取作废重读，不得展示或写回缓存。
   - 若删除由当前有写权限的管理设备发起，收到中枢 `200` 回复后立即在本地乐观清除受影响段和缓存，不必等下一轮拉取。
4. **物理边界**：删除发生时处于离线状态的查看设备，在下次连上中枢前本地缓存仍会暂时保留旧摘要；重新连上后必须在展示刷新前优先应用 `projection.invalidate` / `projection.pull`。

#### 6.9.5 传输方式：本机快路与经信箱（复用 6.8 `down`）

- **直连与本机快路**（同机走 6.10 的 `127.0.0.1:<port>/v1/device`，局域网/任意 URL 走 6.3）：
  - 拉取与按需读取走 `POST /v1/device`。
  - 变更通知：新增可选轻量长连接 `GET /v1/device/events`（WebSocket，握手通过首帧 6.2 信封 `op: "events.subscribe"` 鉴权，仅在直连可用，订阅成功返回一次当前序号）。中枢在 `projection_changes` 推进时只推 `{ "seq": 1044, "epoch": 1, "urgent": true }`，不带任何业务内容；客户端据此立刻调 `projection.pull`。长连接不可用时退回轮询（窗口前台 30 秒、后台 5 分钟）。
- **经中转信箱（复用 6.8 `down`，不改 `relay/` 服务端协议）**：
  - 所有中枢主动下发的消息沿用 6.8.6 `relay.moved` 的加密方式：HPKE auth 模式（`info = "tacit-device-v1/response"`、`aad = 消息 id`），明文顶层含 `kind` 字段。新增 4 种 `kind`：

| `kind` | 明文结构 | 说明 |
|---|---|---|
| `projection.delta` | `{ kind, epoch, from_seq, to_seq, changes, more }` | 常规增量下推，明文 ≤ 640 KiB；若 `more: true`，设备发 `projection.pull` 续拉 |
| `projection.invalidate` | `{ kind, epoch, to_seq, items: [{ kind, id }] }` | 删除/隐私撤回的紧急失效通知，不含任何业务正文 |
| `projection.hint` | `{ kind, epoch, latest_seq }` | 设备离线超 24 小时或增量超过单包上限时的轻量唤醒提示（< 200 字节），由设备主动 `projection.pull` |
| `projection.reset` | `{ kind, epoch }` | 要求设备立刻清空本地缓存并从 `cursor=0` 重拉 |

  - **配额与背压控制（防撑爆 6.8.4 的 100 MiB 空间限额）**：
    - `relay_mailboxes` 记录该设备当前尚未被取走的主动推送 `push_msg_id` 与 `push_seq`。
    - 每台查看设备的 `down` 里同一时刻最多保留 **1 条**中枢主动推送消息。新变更到来而旧消息还在 `down` 里时，中枢先 `DELETE` 旧 `push_msg_id` 再 `PUT` 新消息（非紧急推送合并间隔 5 分钟；`urgent=1` 立即替换）。
    - 超过 24 小时未活跃、还没确认过初始游标或增量放不进一条的查看设备，用一条 `projection.hint` 触发拉取，撤下和重置仍优先。
    - 查看端在窗口前台每 30 秒、后台每 5 分钟读一次 `down`（单台设备每天约 600–1200 次请求，远低于 20000 次/天限额）。未来若需把远程延迟降到秒级，可再为 `relay/` 扩展设备级 `GET /v1/spaces/:space/boxes/:box/watch`。

#### 6.9.6 设备端缓存的保留与清理

- **存储位置与加密**：Mac 查看端在 `<数据目录>/viewer-cache.db` 存放本地缓存（目录 `0700`、文件 `0600`、拒绝符号链接、`PRAGMA secure_delete = ON`、`PRAGMA auto_vacuum = INCREMENTAL`）。底层使用系统 SQLite（`SQLite3`）加逐行 `CryptoKit` AES-256-GCM 加密实体正文（`kind` 和 `entity_id` 明文用于索引与保留清理，AAD 绑定 `kind` 与 `entity_id` 防止整行调换），密钥（32 字节）经 `/usr/bin/security` 存钥匙串（service `tacit`、account `viewer-cache-key`，兼容旧 `record-anything`）。不引入 SQLCipher（原因：Mac 端没有 SQLCipher 依赖，为一份可重建的投影缓存不值得引入第三方 C 库）。
- **保留规则**：
  - `day`：默认保留最近 **90 天**；超过 90 天的日期按需通过 `timeline.query` 读取，只留内存。
  - `project`、`project_context`、`now`：保留全部未删除项；`thread` 保留全部 `active` / `paused` 及近 30 天更新的 `archived` 项。
  - 按需取回的原始记录（`records.get` 等）：**仅存内存 LRU**（上限 50 MiB 或 200 条、闲置 10 分钟过期），**不落盘**；窗口关闭、锁屏或收到 `record_gone` 立即清空。
  - Mac 缓存文件超过 **128 MiB** 时优先清理早于 30 天的 `day`，随后执行 `PRAGMA incremental_vacuum`。保留有权查看的离线历史，文件可能超过该值。
- **整库清空条件**：收到 `projection.reset`、中枢返回 401（设备被移除）、切换绑定中枢（`hub_id` 变化）或权限被降为 `collect` 时，立即删除 `viewer-cache.db` 及桌面小组件快照。

#### Android 查看端（2026-11-24）

- 新 Android 只读这部手机写的单场总结；开着总结时可从当前后台取得专名（6.5）。断开、移除或丧失对应权限后撤下该连接的投影、原文缓存、已失效的后台专名及旧总结缓存；本机录音、设置、声音、转写、own 和已经收到的真删、私密修正、退出整理继续生效。
- Android 设备可使用采集或查看邀请，也可在这两种权限之间切换。Mac 设置的“添加设备 → 手机”签发查看邀请。既有手机配对继续有效。设备协议 `relay` 的加密成功回复含当前设备的 `role`，Android 仅在 `view` 下拉取，旧中枢未返回权限时按采集处理。
- 打开 App、前台每 30 秒及现有的 15 分钟定期同步检查时间线。直连优先，经信箱处理 `projection.delta`、`projection.invalidate`、`projection.hint` 和 `projection.reset`，遇到缺口从已保存游标拉取。同步只保存 `day` 实体，冷启动使用 `window_days=30`。游标和最近 30 天的实体原子写入同一个 Android Keystore AES-GCM 加密快照，落盘后确认。删除、原文失效与重置先应用到缓存，采集权限、设备请求 401、解除配对或信箱凭证被拒时清空。
- 时间线按天显示概述、已整理段落和当天草稿，按手机本地日和私密分组先建立本机对话行，音频索引过期但有本机转写也建行。逐段用 record_ids 对照这部手机实际录制的根 ID；全部为本机的重复投影仅保留相应本机行。混合段保留一次标题、描述及远端原文入口，内嵌每场匹配的本机对话入口，离线可读，不再另列同场。按手机本地日去重。同一场命中当天多个混合段时，按该日列表既定顺序仅在第一个匹配段放本机入口，其余段仍保留共享内容。跨日不移动本机行，也不把不同段或日期的 ID 汇总成覆盖证明。根 ID 缺失或无法可靠归属的旧段独立保留，不按时刻、标题或设备类别推断。多台设备出现在当天时间线时，简约档提供设备筛选，默认显示全部设备，筛选后只显示所选设备的段和本机录音，概述也随之收起；没有 `devices` 的旧缓存段继续显示以保持兼容。经信箱的投影和原文读取回复不进入手机持久同步日志。
- 详情先显示缓存，随后用 `records.get` 和 `include_corrections: true` 取当前版本，网络不可用时保留已经显示的缓存。先保存最近 30 天段落引用的非私密原文，新端按下文继续补齐。按连接和根记录 ID 存入手机独立的 `sync/timeline-originals.db`，使用 SQLCipher 和 Android Keystore 包裹的随机 32 字节密钥。屏幕和浏览器只保存应用、标题、开始时间和时长，正文显示沿用过期状态。“问问”读取的指定版本和 Mac 缓存沿用各自规则。
- `records.get` 仅在原文及其修正链对查看端可见时为每页记录版本返回 `cacheable: true`。旧版本中枢缺少该字段时手机不落盘。`exclude_body_sources` 可指定最多 50 个来源名，命中根记录或该版本的来源时返回空正文和 `body_omitted: true`。`max_body_chars` 可按 Unicode 码点限制每个版本的正文，超限时返回其前缀及 `body_truncated: true`。分页只覆盖实际返回的正文范围，带游标续读时参数保持一致；省略两个参数时读取完整正文。直连时间线同步成功且投影回复声明 `original_prefetch: true` 时，手机在后台按 50 个 ID 一批补齐缺失缓存，略去屏幕和浏览器正文，其余正文每版最多预取 50,000 字符。打开详情时再用完整版本替换截断的缓存。后台预取只走直连，并为正在打开的详情让路。
- 删除、转私密、改正、退出整理和重听结果更新后，中枢用 `record_gone` 撤回旧原文。手机在提交投影游标和确认前删掉对应缓存，离线时等下次连上。仅撤下某天投影时按记录 ID 保留原文缓存，超过 30 天后仅清理未纳入授权历史的预览。断开、被移除、降为采集、投影重置、单段删除重置或清理空间中的可重新下载查看缓存时，整库和附属文件一并删除；缓存使用量计入该清理项。
- 补整理今天（2026-12-05）：今天的时间线在前台显示时，手机按 Mac、Windows 同一条规则判断（样例 `schema/fixtures/timeline-catch-up.json`：有草稿、`detail.cutoff` 落后至少 30 分钟、这台手机 30 分钟内没请求过），发 `timeline.catch-up { date }`，`date` 是草稿所在 `day` 实体的日期（中枢的今天）。中枢只受理自己的今天，每台设备 30 分钟最多一次（记在内存，重启后可提前一次），按 4.8 入一条 `regen_days`（from = to = 今天），同类请求在排队或执行时合并。返回 `{ request: { id, status } | null }`，`null` 表示不是今天或未到间隔；日期格式非法 400。直连收到请求对象后前台每 10 秒刷新一次，直到当天的已整理部分（`cutoff`、概述、已整理段）变化或满 3 分钟；经信箱只投递不等回复，结果随下一次下推到达，回复由下一次扫信箱删除。旧中枢不认识这个 op，回 400，手机忽略。
- 认群名（2026-12-11）：手机导入微信转发、本机没记住这个群时，发 `wechat.forward.match { messages: [{ sender, t, body }] }`（1–200 条，`t` 为毫秒，只送纯图片、纯视频以外的消息）。中枢把消息按相邻间隔超过 60 分钟切段，在每段前后 60 分钟内的非私密微信记录里按聊天分组，用上文“微信导入去重”的对齐逐个比较（按其中“手机问群名”的放宽条件）；覆盖率（同上文归并）至少一半的段按聊天累加对数，合计最多、至少 2 条（只有 1 条时 1 条）、且不和第二名并列的聊天胜出。聊天名的别名也只用非私密记录，转发名或归并目标里有私密记录的归并不用，回 `{ chat, speakers }`；`chat` 为归并别名后最常见的写法，没有可信答案时为 null；`speakers` 只列对上的发言人，值为 `me` 或 `other`，同一人两种都有时不列。只读，`view`、`admin` 可用，只采集的设备回 403，旧中枢回 400。手机只在 `view`、`admin` 角色时发，只送时间最近的 200 条，发言人截到 512、正文截到 20000 个 UTF-16 码元；从排队到收到回答一共最多等 5 秒，等待期间配对换了电脑就不发，失败或超时照旧请用户填写。
- 现在整理（2026-12-10）：手机首页看今天、有草稿时，草稿数量后面带“现在整理”。点按发 `timeline.organize-now {}`，中枢按 4.8 的 organize_now 处理（设备键是这台手机），回 202 或 200 和 `{ request, already_organizing, cooldown }`；请求体里的其他字段忽略。手机按 `cooldown.kind` 显示冷却原因和 `until` 的钟点，直到 `until`。旧中枢不认识这个 op 回 400，只采集的设备回 403，手机收到 400、403、404 时隐藏入口。
- 跟着现在整理（2026-12-14）：手机每 10 秒发 `timeline.organize-status { request }`，直到请求结束。回 `{ request: { id, status, created_at, error?, unfinished_drafts? }, cooldown }`；编号不是 organize_now 时 `{ request: null }`，`request` 不是字符串 400。旧中枢回 400，手机改回等草稿变化。

##### Android 授权文字历史和共享记录管理（2026-12-16 用户确认）

- `projection.pull` 可带 `shared_history: 1`。支持的中枢只在 Android 直连回复里回显该能力。旧端忽略新字段，不发新操作。原来 30 天的快速加载和失效机制保留。历史的清单、正文、旧日页、续传位置和搜索索引都在原文加密库，按配对隔离，随该库清理。手机自己的转写仍由本机库负责。
- `history.shared` 只允许直连的 Android 查看设备，沿用设备加密信封，不能请求私密数据。两种请求都要带 `epoch`，窗口已重置返回 409。先处理紧急撤回，再按页取最近文字和旧日页，保存后才推进各自游标。中枢与权限变更、原文撤回和重置都能使在途结果失效。
  - `{ kind: "records", epoch, since?, cursor?, limit? }`，每页 1–500 条，默认 200。按同步序号倒序，返回 `{ records: [{ id, version_id, device, source, date }], through, next_cursor }`。第一轮从 0 开始，一轮内保持相同的 `since`，末页成功后才用 `through` 作为下一轮起点。补录的旧内容也能进入下一轮。撤回后仍可见的记录按当前版本重新排入增量，不改变原入库顺序。日期按中枢归日。清单只含可见根记录和当前版本 ID，不给正文。
  - 版本缺失、截断或不一致时，用 `records.get` 取完整文字，带修正并排除屏幕、网页正文，不设预览字数上限。再检查 `cacheable`、来源设备和删除状态。原声不传。旧版在 `record_gone` 到达时先撤下，直连重新核实后才可以保存新版。
  - `{ kind: "days", epoch, before?, limit? }` 从中枢日期 `before` 之前向前取，或用 `dates` 指定要重新核实的日期，每次至多 4 天。返回 `{ days, next_cursor }`，按原 `day` 规则过滤、裁剪过大的展示内容。日期组过大返回 413，拆开重试。正文独立分页。
- 手机仍是 `view`。中枢本机通过现有设备权限接口以 `role: "view", manage_shared: true` 单独授予，改回查看传 `false`。旧配对、旧邀请和升级默认不授予。支持该操作的本机设备列表给 Android 行返回布尔值 `manage_shared`，缺字段时不能授予。授权生效后，`relay` 和 Android 的 `projection.pull` 回复中才有正整数 `shared_revision`。撤销再授权也会换版本。
- `shared.write` 允许直连和信箱，必须是已获授权的 Android 查看设备。每次带 `action`、`mutation_id`（ULID）、`shared_revision`。只接收下表各操作的字段。成功返回 `{ accepted: true }`。相同设备和授权下重发同一操作 ID 只执行一次。此权限不扩大通用 `ingest` 或 `delete` 的范围，不授予管理设备、读私密或清除全部原声的能力。

| action | 其他必填字段 |
| --- | --- |
| `record.correct` | `record_id, version_id, text` |
| `record.delete` | `record_id, version_id` |
| `quote-marks.set` | `record_id, version_id, start, end, marked`，沿用 UTF-16 半开范围 |
| `segment.correct` | `date, id, t_start, record_ids, version_ids, expected_description, description` |
| `segment.delete` | `date, id, t_start, record_ids, version_ids, expected_description` |

- 写入时在同一事务核对权限、当前原文版本、完整段成员及原描述。版本 ID 和记录 ID 顺序逐条对应。权限不符返回 403，无法访问的记录返回 404，版本过期返回 409。跨设备删除沿用远程限额，删除范围含私密版本时拒绝。手机加密保存尚未确认的操作，冲突保留改写草稿，由用户对照后决定，删除不自动改投新版本。撤权或换配对时取消旧授权下的操作。
- Mac 和 Windows 管理设备用 `projection.pull` 确认 `write_guard: true`。远端单条改写或删除必须带看到的 `expected_version_id`，段改写或删除必须带原 `t_start`、`record_ids` 和 `expected_description`。缺失返回 428，过期返回 409。新桌面不向未声明支持的旧中枢降级发送。逐句纠错、普通采集、本机和手机各沿用自己的校验。

#### 6.9.7 实现说明与边界

- 缓存加密采用系统 `SQLite3` + 每行 `AES.GCM`（AAD 绑定 `kind` + `entity_id`），`kind` 与 `entity_id` 明文存储以支持按天清理和索引，密钥存钥匙串 `tacit` / `viewer-cache-key`（兼容旧 `record-anything`）。
- 下推 `day` 实体不含旧字段 `detail.timeline`（章节）；Mac 查看端在解码本地 `day` 缓存时按 `detail.items` 自动合成章节供详细档时间轴使用，“未入时间线”逐条标记按下推的 `omitted_record_ids` 显示。
- 开放区间或覆盖当前时刻的 `records.list` 查询绕过 10 分钟内存 LRU 缓存，避免新采集记录滞后展示；单条原文（`records.get`）与历史日期列表照常使用内存 LRU，锁屏与关窗时清空。
- 事项 `level=evidence` 层与超过 30 天已从本地缓存清理的归档事项详情按需走中枢读取；删除发生时处于离线状态的查看端在重连前仍会暂时显示旧缓存，重连后优先应用失效通知。

---

#### 6.9.8 本机增量备份与换机恢复

- 新版记录库的撤回历史随删除、转私密、撤下摘录或笔记引用推进。可写备份位置另外保存经认证的进度，发布前复查。旧写入端必须能证明当前历史延续最新恢复点和独立进度，冲突或回退时报 `backup_revocation_unverified`。恢复、验证、列录音和取回素材都执行同一检查。单段删除仍使用独立的操作记录和重放规则。
- 完整密钥导出可以在原有加密后缀中捎带撤回历史的校验信息，未删过谈话片段也可能有该后缀。单文件离线后无法获得新进度。缺少独立证据时，普通文字恢复会提示风险，摘录及笔记引用保持 `pending`，搜索、复制和回听均不可见。已知撤回后的旧点不靠隐藏提示放行。同时过期的文件、密钥和离线副本无法证明最新状态。
- 桌面恢复验证中如有录音，`recording_review` 提供 `checked_at,source,days,inspected,checked,eligible`。文件和目录核对素材，直连云端只核对清单。一次只检查一个位置，没有两份相互独立的恢复证据，`eligible` 为 0。验证不触发清理。

- 三端的服务商、地址模板、参考额度和保留份数见 `schema/fixtures/backup-providers.json`。Cloudflare R2、Backblaze B2 生成 S3 配置，InfiniCLOUD、坚果云和 123 云盘生成 WebDAV 配置。保留自定义 S3、WebDAV。预设不改变云端数据格式。切换服务商时丢弃旧表单凭据。展示的占用按该库当前可见的备份及其引用的对象去重，服务商账户的其他数据、历史版本和回收站无法据此推算。月上传额度与存储容量分开提示。
- 桌面 `backup estimate --data-dir <目录>` 只在本机估算全量备份，返回 `estimated_bytes`。对本机已保存的备份位置，`backup space --data-dir <目录> [--keep N]` 按原范围估算下次新增，返回 `points`、`keep`、`used_bytes`、`estimated_bytes`、`removable_points`、`reclaimable_bytes`、`plan`、`limit_bytes`、`monthly_upload_bytes` 和 `warning`。估算失败时新增量为空，仍可查看和清理远端备份。未知额度为空。预计占用达到参考值的 90% 时提示，文件夹比较实际可用空间。月上传提醒计入该设备和连接本月已记录的上传量。空间检查不自动轮询云端。
- 若最后一份长期档案恢复点在最近 `keep` 份以外，桌面 `backup space` 额外返回 `extra_archive_point: true`。此时保留 `keep + 1` 份，`removable_points` 已排除该档案。若它在最近范围内或没有档案，省略该字段。预览和确认显示相同的保留总数，不改变传入 `prune` 的 `keep`，也不向用户提供跳过档案保护的参数。共用样例见 `schema/fixtures/backup-archive-space.json`。
- 每次默认保留最近 3 份，可选 1 到 100000。确认后才执行 `backup prune --data-dir <目录> --keep N --plan <预览值>`。预览值绑定目标、保留数、经过认证的恢复点及待清理对象。拒绝其他路径或临时传入的账号。预览失效报 `backup_plan_changed`，无法确认安全时报 `backup_cleanup_unsafe` 或具体的校验错误。先重建并核对最新文字库、独立删除记录和保留数据块，再从最旧的索引开始删除。只删除旧备份独占的对象。返回 `removed_points`、`removed_bytes` 和 `incomplete`。中断时本机加密保留已确认清理的对象清单，重新检查并确认后，可继续清理没有再被引用的剩余文件。清理时逐块复核目标和已发布清单。不会扫描并删除未知文件，也不删除服务商保存的其他版本。每个存储位置只允许一台设备写入。B2 删除指定已验证的对象版本。若 B2 明确拒绝条件创建（HTTP 501），重试前须重新确认目标不存在，手机更新自己的目录也须重新核对原版本。遇到冲突或回执丢失不按此方式重试。
- 旧版清理中断时，清单可能无法区分已完成与仍在途的删除。即使当前已找不到对象，桌面端也不会在同一位置重新写入、引用或再次删除这些无法核对的块。更换登录名也沿用此限制。其他位置的旧清单只能阻止复用相同对象，不能授权此处删除。保存受阻时保留旧文件，选空位置重新备份。

- Mac 和 Windows 在新选位置或明确确认扩大范围时传 `--media include`。原位置的“立即备份”和定时任务不传 `--media`，沿用保存的范围。设置页按当前配置显示范围，和上次恢复点的素材数量分开。命令行 `backup save --media include|audio|frames|exclude` 在文字历史之外选择本机两类素材、仅录音、仅窗口截图或不含素材。不带参数时沿用该位置的选择。旧配置的 `include_media: true` 仍代表两项都选，缺省只备份文字。单选时状态带 `media_scope: "audio" | "frames"`。云端连接与范围共同加密。修改后若网络失败，调度仅保留新旧范围的交集。`last.media` 报告上个恢复点的录音数、截图数和未完整备份的录音数。
- 可选的 `metadata.media` 是加密索引的一部分。只收录本机已结束录音里登记的音轨、对应时间信息和库中仍有记录的窗口截图。设备密钥只用于在来源机上解密。每个素材对象使用按备份库区分的独立子密钥和随机 nonce 做 AES-256-GCM 封装，认证数据为对象编号。编号由数据库密钥对用途、备份库编号、相对文件名及明文做 HMAC-SHA256 得出，存放在同一 `blocks` 目录。重复使用时验证已认证的强版本标记或解密核对内容。文件名、时间和录音轨道不会以明文出现在存储服务。录制中、切除尚未完成和本机代次落后的录音留待下次。已切除的音轨按生效版本生成，绝不回退到残留的旧文件。
- `backup export-media --data-dir <本机目录> --point <恢复点> --output <另存位置> --format database|sealed` 通过 `--bundle <位置> --key-stdin` 或 `--cloud-stdin` 解锁。先校验文字库与独立删除记录，再核验素材，发布前复核删除记录。不能通过重放文字删除来放行旧素材。只在用户选择的位置新建独立目录，写出未加密的音轨、截图和时间信息。可在有历史的电脑上执行，不改录音目录、配对或文字库。文字恢复仍可独立执行。

- 自带存储使用同一套本机命令。`backup save|points|verify-recovery|restore-local|recordings|export-media --data-dir <数据目录> --cloud-stdin` 从标准输入读取单个 UTF-8 JSON 对象（最多 16 KiB），字段为 `provider`（`s3` 或 `webdav`）、`endpoint`、`username`、`password`。S3 用访问密钥 ID 和访问密钥作为用户名与密码，另带 `bucket` 和 `region`。验证、恢复或另存素材时另传 `--point`、`--format`，JSON 中的 `secret` 是原电脑的完整密钥备份。凭据不进参数、状态和日志。正式地址只允许 HTTPS，本机回环允许 HTTP 测试。
- 云端 `tacit-backups/` 下的 `store.json` 标识库，`blocks/<密文 SHA-256>` 复用已有文字库数据块，新上传块读回核验后才发布 `points/<恢复点>.json`。独立的 `deletions.enc` 保存加密删除水位。有新删除时立即调度，先更新水位再上传数据块，上传结束后复核。恢复时校验索引、每个块、数据库和删除记录，缺失或校验失败不发布。本机只在首次成功后加密保存连接，`backup disconnect-cloud --data-dir <数据目录>` 仅解除该连接。
- 发生过单段删除时，桌面 `keys export` 在 Mac 数据库密钥行或 Windows 密钥行末尾附加 `# TACIT_CUT_V1_SECRET=…`，用数据库密钥派生的独立子密钥封装版本化的删除指纹密钥和操作校验密钥。云端恢复点和水位均不含该材料。恢复时用库里的验证值和独立水位核对，保留原指纹使用的后台编号，配对身份仍由目标机管理。校验材料不得替换目标机已有的不同密钥。未删过片段的库继续接受旧格式。

- 桌面 `backup save --data-dir <本机目录> --output <同步目录> --drive --media include` 选择一个由网盘客户端同步的本机目录。新块和待发布索引读回一致、删除水位匹配且加密镜像写入成功后才发布恢复点、切换自动备份位置。`status` 的 `drive: true` 只说明使用同步目录，成功时间只表示本机写入完成。`backup disconnect-drive --data-dir <本机目录>` 只移除该配置。目录内的数据由用户的网盘客户端上传，Tacit 不持有这些网盘的登录信息。
- 桌面 `backup pack --data-dir <本机目录> --output <已有文件夹>` 新建单个 `.tacit-backup` 加密快照。返回 `path`、`created_at`、`written_bytes`、`records` 和 `media`，不改自动备份位置、范围、删除确认或调度。文件依次为文字库密文块、素材密文块、UTF-8 JSON 索引 `{store,point}`、4 字节小端索引长度和 ASCII 结尾 `Tacit/desktop/1\n`。用原增量恢复点的认证索引约束顺序、大小和哈希，额外要求加密元数据内 `portable: true`，索引最多 128 MiB。先在同目录写临时文件，整份读回、核对删除状态，再重命名。
- `points`、`verify-recovery`、`restore-local`、`recordings` 和 `export-media` 的 `--bundle` 可直接接收桌面文件。只恢复文字时按偏移读取文字块。核验或另存才读取素材。新导出的完整密钥在已有的加密片段删除材料内包含删除历史摘要。单文件中存在已提交的片段删除时，只有与其完全匹配的独立密钥备份才能在新电脑恢复。原电脑或更新的密钥可以否决过期版本。离线旧文件与其旧密钥无法得知后续删除。
- 桌面 `backup recordings --data-dir <本机目录> --point <恢复点>` 与 `export-media` 共用来源参数、密钥和删除核验。清单只返回 `{token,day,time?,bytes}[]`。传 `export-media --output <已有目录> --recording <token>` 时，另存的文件夹内只有这段录音及其时间信息。选择码无效时中止，不回退到全量。直连存储列出或另存录音时，允许复用本机同位置、长度和密文摘要均与认证索引匹配的文字库数据块。恢复文字、验证备份始终从选定的备份读取。
- 桌面 WebDAV 遇到 HTTP 429 时，单次操作共享等待预算并尊重 `Retry-After`，预算不足返回 `backup_cloud_rate_limited`。短暂的读取失败可以重试。写入只在明确收到拒绝后重试，结果未知时保留原有回执和复核流程。
- Mac、Windows 在本机绑定下通过本机命令管理备份。选好文件夹后，`backup save --data-dir <数据目录> --output <备份位置>` 创建首个恢复点。以后的 `save` 复用已保存的位置。中枢定时运行 `scheduled`，距离上次成功满一天时才保存。`status` 返回位置、最近成功时间或当前错误。
- `Tacit Backups` 下的 `points` 保存每次恢复所需的完整索引，`blocks` 按密文哈希共享 256 KiB 文字库数据块，最后一块可以更短。先取得一致的加密快照，剔除试听音频，再写数据块，最后发布经过认证的索引。恢复密钥单独保存。
- 桌面 `backup verify-recovery --data-dir <本机目录> --format database|sealed` 接受 `--bundle <位置> --key-stdin` 或 `--cloud-stdin`，通过 `--point` 指定恢复点，旧版整库包省略。仅用传入的密钥，在临时目录重建、迁移和换钥，不安装密钥或替换本机库。已发生片段删除时必须同时核对密钥备份中的校验材料和独立删除记录。本机记录只用于拦截过期恢复点。结果见 `schema/fixtures/backup-recovery.json`。本地逐个解密核对清单中的素材，用户主动验证云备份时只下载完整文字库和验证所需的索引、删除记录。素材失败单独报告。原有 `backup verify --point` 保留原返回格式，素材验证失败仍报错。
- `backup points --bundle <位置>` 可列出恢复点。桌面恢复使用 `restore-local --bundle <位置> --data-dir <目标> --point <恢复点> --format database|sealed --key-stdin`。源密钥从标准输入读取。旧版整库包省略 `--point`。在独占目标库后检查原文、墓碑和远端配对，核验备份并用目标本机保护的密钥存储。切换时保留本机身份，旧设备需重新配对。崩溃重启后按数据库更名的提交点完成或撤销未发布的步骤。

**Android 手机独立备份**

- 手机通过 Android 系统选择器创建和打开 `.tacit-phone` 文件。每份有独立的手机恢复密钥，不保存网盘授权或更改自动备份。沿用手机加密分块、恢复点和目录格式。文件头为 ASCII `TACIT-PHONE-FILE-1\n`，按文字、录音、恢复点、目录的顺序，每项先写单字节名称长度、ASCII 对象名、4 字节大端密文长度，再写密文。零长度名称后跟整份内容的 32 字节认证标签。密文合计不超过 64 GiB，恢复点和数据块合计不超过 100000 个。恢复前重新核验整份文件，只暂存所需类别的密文。手机与桌面文件不互通。

- 首次估算不需要存储账号，使用临时密钥在手机上模拟分块。云备份内部的 ZIP 采用稳定的条目时间和内容时间，实际备份时间在加密目录中，手动导出保持原样。用量只统计当前删除状态下的有效版本。清理时按目录中的发布顺序保留，核对目录、删除状态、备份内容和版本标识，先发布并读回保留目录，再有条件地删除不再被引用的对象。服务不提供必要版本信息时停止清理。目录更新后若删除中断，原手机在本机保存的加密待清理清单可用于重新预览。再次核验所有保留版本后，仍需用户确认才会继续清理。

- 手机直接访问 HTTPS S3（路径式，SigV4）或已有的 HTTPS WebDAV 文件夹（Basic）。手机备份与桌面库独立。每次新建连接产生 32 字节随机恢复密钥，单独导出为 `TACIT_PHONE_V1_SECRET=` 加无填充的 Base64URL。新版开启和手动备份时包含私密文字和本机录音。成功后将连接、密钥与备份配置保存在本机 SQLCipher 库，自动任务沿用保存的配置。停用后清除该配置并取消调度。
- 每组对象使用 `tacit-phone-v1-<命名空间>-` 前缀。恢复密钥通过 HMAC-SHA256 分别派生命名空间、各类内容标识和 AES-256-GCM 密钥。对象为 12 字节随机 nonce 加带认证标签的密文，附加认证数据为完整对象名。加密 `index` 记录删除状态和可用版本，`point` 记录有序的 `text` 和 `pcm` 块。手机文字沿用手机文字导出格式，云备份包含私密文字，普通明文导出的默认设置不变。原声是本机未过期的加密录音解出的 16 kHz 单声道有符号 16 位小端 PCM。录音可能包含私密谈话。声纹、配对和云存储凭据不进入备份。
- 新块写入后读回核验，已有录音块按上次验证的强 ETag 或解密比对复用。更新索引前核对前版，服务支持时使用条件写入并读回。应用只在原手机更新该组备份，其他设备通过恢复入口读取，不会接管定时写入。记录墓碑或已完成的片段删除变化后，先使此前的恢复点失效，再发布新版本，离线时可能延迟。这不会物理删除旧对象。恢复前核对当前索引、删除状态和所选块。文字验完整包后用一个事务补入，跳过已存在和本机已删除的记录，沿用手机导入的同步规则。另存录音通过系统文件选择器输出未加密的 WAV 压缩包。
- 原手机直连备份时在本机加密记录可核验的逐句位置，不改变云端分块格式。本机缺少对应原声、转写与备份身份仍匹配时，回听只取目标采样区间覆盖的块。读取前后复核授权、删除状态、来源和索引，校验失败、取消或来源变化时不播放。播放不另存文件。换机、单文件或没有位置的旧备份仍可按天另存。

- 对于经直连或信箱收到的记录删除，Android 在本机加密库中登记仍在机上的录音记录 ID，撤下待发送的临时副本。标记参与恢复点失效判断。原声清理未确认时，关联的原文和修正暂缓上传，新恢复点暂缓发布。无关文字可继续同步。清理成功后，在写入删除结果的事务中移除对应标记。
- 只清原声的 `audio.sync` 请求按电脑和请求时间固定手机首次接收时间。直连和信箱在同一事务中记录时间与待清理范围。片段引用走记录删除，不当作整份录音。新备份按原声归属检查跨文件尾音，清理未完成时不得发布含这些录音的恢复点。仅清理原声不撤销旧恢复点，也不改变文字记录。上传途中若收到删除请求，下次写录音块、恢复点或目录前重新核对本机状态。已经发出的请求仍可能到达存储服务。
- Android 0.32.0 及更早版本未保存原声清理的首次接收时间。升级时从现有配对、已记住的配对和文字送达记录中识别旧电脑。首次新轮询与旧回包分开处理。直连可能已执行同一请求但没送达回执，后来的信箱请求时间不能作为安全删除边界。旧回包和旧电脑首次新轮询遇到的未登记请求，只按电脑截止时间与手机首次可核实时间的较早值暂停相关备份，不据此删除原声。已知的单条原声引用仍可单独处理。只要仍有范围内的录音、未完成的写入或可恢复的片段，就不确认这个时间范围。只有新轮询的有效响应（含空响应）才能结束该电脑对当前设备编号的升级保护。重新配对更换设备编号时恢复保护，同一请求再次到达时仍沿用已保存的判定。对有时间删除依据的请求，正在采集的麦克风和通话在手机首次接收时就划分保留范围。即使录音库正忙、信箱回执失败或清理延迟，之后录到的声音仍能独立保存。
- 手机确认清除全部原声时，在加密清理清单内保存当时的待处理截止时间和引用。中断恢复后，待本机删除写稳才移除这批标记，保留后来到达的请求。B2 条件写入退回到先读后写时，在 HEAD 返回后、再次 PUT 前复核本机状态，修复旧目录和清理历史备份时也适用。
- Android 发布含录音的目录前，在本机保存与该次加密目录一一对应的加密回执。未确认的写入可能晚于超时后的读取到达。原手机读取时排除匹配的未确认版本，下次写入前先恢复可用目录。首次启用中断且没有此前的有效版本时，原手机可使用保存的恢复密钥，核对原目录并确认撤回。此操作不启用自动备份，不删除云端加密对象。其他设备没有这份本机回执，在原手机完成撤回前仍可能读到未确认的版本。

#### 6.9.9 配对设备的备份范围与网盘文件

- 文字库备份成功时从该快照按设备统计记录条数。计数用库标识和快照时间绑定，加密保存在本机。读取状态不挂载网盘、不重新扫描备份。直连的设备列表可返回 `library_backup: {target: off|folder|drive|cloud,last?,problem?}`、各行的 `main_computer`、`backup_records` 和 `phone_backup`。旧快照、未报告和无法确认时省略对应字段，不用当前记录数代替。写入网盘目录的回执不表示网盘客户端上传成功。
- Android 的 `view` 角色经直连调用 `relay` 收到 `backup_status: 1` 后，才在直连 `sync` 中附上 `phone_backup: {version:1, mode:off|text|audio|unknown,last?,has_audio?,problem?}`。主电脑按角色版本在内存中暂存最近一次报告和接收时间 `observed`。响应的 `library_backup` 仅附这台手机的 `records?` 和 `join?`。不传账号、路径、密钥、原文或服务商错误。中转信箱不交换备份状态与文件。样例见 `schema/fixtures/backup-coverage.json` 和 `schema/fixtures/drive-transfer.json`。
- 仅主电脑本机、未冻结、当前自动备份选择了同步目录时，可从设备行读取 `drive_backup: {selection,join?}`，并以 `PUT /v1/settings/devices/:id/backup`、`{enabled,selection}` 允许或停止接收。只允许已配对的 Android 查看设备和 Mac、Windows 的查看或管理设备。授权绑定备份位置、设备和角色版本。旧选择无效，重新授权生成新 `slot`。配对和升级不会自动授权。每个来源端另行保存恢复密钥、确认后才发送。
- 设备操作 `backup.transfer` 限直连。`status` 返回可用性及本设备的文件信息。关联电脑即便未获准传录音，也可在此响应中取得 `library_backup`，仅含备份类型、成功时间、是否有错误和自己的可选文字计数，查看设备无权列出其他设备。关联电脑另用 `proof` 核对本代录音的原始记录、设备、时间及删除状态，在 `begin` 和 `finish` 前复核版本。主电脑按首次核对时的入库序号固定本次范围，后续新增留到下一次。删除、剪切和撤权仍立即生效，入库序号留在主电脑内存。`begin` 返回一次性 `upload` 与 `chunk_bytes`。每次 `chunk` 按顺序发送 `offset` 和 `data`，每块最多 512 KiB，按无填充 Base64URL 编码，确认 `next`。`abort` 或空闲 15 分钟终止传送。主电脑读回分块，接收过程中按 Android 读取器的次序和尺寸上限检查手机文件头、文字、录音、恢复点和目录。`finish` 比较总长度和 SHA-256 并检查文件结构，先记待发布回执，再用临时文件替换授权对应的旧文件。不能确认归属的同名文件拒绝覆盖。接收方没有文件密钥，完整解密验证由取回端完成。
- 每份日常备份授权对应 `Tacit Backups/Devices/` 下一个文件，传整份，成功后取代上一份，独立于主库增量恢复点。授权撤销不擦除旧文件。Android 写 `Phone-<slot 前八位>.tacit-phone`，含本机可备份文字和保留录音。电脑写 `Computer-<slot 前八位>.tacit-backup`，格式 `tacit-recordings`，只含当前配对中核实过的完整录音。私密内容也在对应加密文件中。无法证明完整、已剪切、未结束或旧代次的电脑录音不纳入。主电脑发给这台电脑的核对清单最多含最近 25,000 条符合查询条件的记录。旧副本不随删除自动失效。
- 电脑来源端通过原生宿主的私有管道调用 `backup linked --data-dir <目录>`。命令仅接受当前配对的 `status|prepare|enable|run|scheduled|stop|archive-enable|archive-disable`。恢复密钥标记为 `TACIT_RECORDINGS_V1_SECRET=`，仅 `prepare` 可交给原生宿主复制。界面只见复制结果，传送请求不含密钥。Mac 在本次会话首次确认查看权限前仅允许查看本机是否开启及停止，不允许联网传送或复制密钥。独立录音文件的恢复点标记 `recordings_only: true`，支持验证、列出录音和按日期另存，禁止恢复文字库。
- 文字库 `verify-recovery` 在换机清除配对身份前，按所选备份里的设备统计 `records_by_platform`，无法识别的归入 `other`。Android 打开单个手机文件时完整核验，独立云备份可主动下载并验证全部内容。按日期另存手机录音用当前手机的本地时区选片段，云端只取所选录音块，单文件须读完整份。另存的媒体均为明文。

#### 6.9.10 长期保存、抽查与逐句回听

- 长期保存独立授权，默认关闭。Mac、Windows 使用本机后台并已完成包含文字、原声和截图的整库备份时，可以在同一位置开启。宿主按当前本机代次调用 `backup archive-status|archive-enable|archive-disable|archive-check --data-dir <目录>`，后三项另带状态返回的 `--plan`。更换位置、角色、范围或重新确认会让旧选择失效。停用无需访问存储。第一次成功写入前不报告已保存。
- 本机恢复点中的加密 `archive` 元数据绑定上一份已授权档案、删除进度和录音来源。新恢复点沿用仍能核对且未撤回的素材，复用相同对象。日常清理和主动删除分开判断。上次归档时的历史证明、剪切代次或当前授权无法核对时，拒绝发布可能复活旧资料的新点。停用期间的普通恢复点不会自动成为档案。核验每批最多读取 64 个文件，按对象摘要续查，累计 32 MiB 时换批，单个更大的文件仍单独核验。
- 大型长期档案的清单按素材和来源证明分成加密页，每页最多 512 项。加密根索引用 `archive_pages: 1`、`header` 和 `pages` 记录各页的密文摘要、大小、类型和来源范围。目录、存储桶和中转设备看不到这些范围。文字恢复只需根索引和文字库。逐句回听须核对对应录音的清单和来源页，备份续存和清理须核对完整清单。旧版无法读取分页根索引时会拒绝打开，不能据此清理数据。
- 停用后，普通恢复点内的 `archiveAnchor` 绑定此前档案的编号、密文摘要和本次素材范围。只有在明确恢复素材时才按当前快照和删除证明重建可取回的列表。普通恢复点不会替代停用前的授权档案，也不会启用应用内回听。
- 网盘代收还要求主电脑、对应设备和来源端的长期授权均有效。直连 `backup.transfer status` 和发给该手机的 `sync` 回复中的 `library_backup.join` 可带 `archive: true`、`archive_session`。该标识与本次授权和目录绑定，不凭单文件的 `slot` 续用。暂时离线只暂停传输。停用再开启即使 `slot` 相同也需要来源端重新确认。日常授权、已配对、升级和读取历史均不能开启长期保存。
- 直连沿用 512 KiB 分块。独立的 `archive-begin|archive-chunk|archive-finish|archive-abort|archive-read` 按设备、目录、授权及对象名核对。加密文件先写临时文件，验证长度和 SHA-256 后发布。代收电脑只认有本机接收凭据的对象，不接收来源端的密钥。手机可按偏移读取自己的对象，关联电脑仅能核对大小和摘要。归档和日常文件分别处理未完成的回执。网盘上传进度由用户的客户端确认。
- 代收目录首次写入前先在同级临时目录登记归属，再改名发布。中断时可核对登记继续，拒绝接管同名的陌生目录。手机日常和长期任务共用写入位置，等待后重新检查授权。`archive-finish` 返回 507 时不能推断发布已失败，须保留待确认信息，按上次索引与接收回执重新核对。只有对已确认不可变录音块的 `archive-read` 头部核验发现密文损坏才返回 422 供手机隔离该块。一般冲突、目录归属不明或断线不能当作单块损坏。
- 手机加密备份将未随文件导出的私密修正所产生的限制写回导出副本，不改本机原文。换机时如导入改变了本地私密状态，导入记录和本次档案密钥所属范围、索引摘要、版本、远端与本机状态的对应关系一起提交。只用于重新核对同一份档案，不授予写入权，不保存恢复密钥或目录地址。
- 手机在 `Devices/Phone-<slot 前八位>.archive` 用原手机网盘备份密钥写入不可变内容块，再按上次索引的摘要有条件更新加密索引。撤回时先让旧目录失效，资料无法核实时不重用该录音。每次正常续存从仍获准的历史恢复点轮取一份清单，读回并解密一个文字块、最多四个录音块。进度与回执一起提交。换机可只读打开下载的整个文件夹，按恢复点核验文字和录音，按日另存 WAV。见过更新版本的设备拒绝降级。不掌握更新证据的离线设备无法证明没有较新的撤回。
- 本机保留不延长关联电脑首次上传的日常期限，已存在的过期录音仍可核对回执。日常文件发生冲突时单独报告，长期任务重新核对授权后可以继续。
- 关联电脑在 `Devices/Computer-<slot 前八位>.archive` 每场写一份 `.tacit-backup`。只接收当前配对下经 `proof` 重新核对的完整录音。每天轮查一份仍获准的已存文件，核对代收电脑读取的整份密文摘要，不重新创建已确认后又被移除的文件。独立副本可凭原录音密钥单独打开，不恢复文字或配对。
- 桌面端延长或关闭到期清理时，同一事务内只记下旧期限已覆盖的本机录音编号。仅用于目录已不存在时判定过去的期限，不能用来上传或清理。删除本机采集凭据时连带移除，主动清除全部原声时清空。逐句回听以实录采样和已登记句子为界，未剪切的桌面录音可用最后一个有效音轨锚点补全整秒时间丢失的尾段。
- 回听先用本机原声。桌面端仅本机记录库可以通过原生宿主的私有管道调用 `backup archive-audio --data-dir <目录>`。按当前记录、修订、句子和授权核对，等待、取消、读取后及开始播放前处理失效。手机通过原配对直连核对逐句位置并只取所需音频块。无逐句证据时不猜测位置。恢复或另存不会把原设备的长期写入权限带到新机。网盘目录的读回成功不作为云端上传或自动清理本机的依据。

跨端样例见 `schema/fixtures/desktop-archive-settings.json`、`schema/fixtures/drive-archive.json` 和 `schema/fixtures/archive-playback.json`。

### 6.10 Mac 采集端和 AI 工具接入改走设备协议

中枢已提供本机登记和设备接入，Claude Code / Codex 可经设备协议查询、追加与带入项目上下文。Mac 同机登记后，内建采集上传走设备协议。插件与音频代理、查看窗口和设置页的迁移见 6.10.3–6.10.4。Claude Desktop 沿用旧接入。

#### 6.10.1 身份扩展与历史兼容

- 信封中的 `device_id` 支持 `^(?:android|mac|agent)-[a-z2-7]{8}$`。Android / Mac 邀请以配对请求的已校验平台决定前缀。
- v17 增加 `devices.local_only INTEGER NOT NULL DEFAULT 0` 和可空的 `bootstrap_agent_id TEXT`。已有设备默认保留远程连接能力。双身份登记时，Mac 行关联同一次登记的 Agent ID。
- `ingest` 按已登记的平台检查来源：
  - `android` 允许 `android.*`、`manual.note`、`manual.correction`（仅指向本设备记录）。
  - `mac` 允许 `mac.*`、第 1 节登记的所有 AI 会话来源、`plugin.ext_*`、`manual.note`、`manual.correction`。采集和查看角色的修正只可指向自己的记录，管理设备也可以修正其他记录。
  - `agent` 用 `agent.append` 写文字，在本机用 `agent.import` 导入媒体，调用 `ingest` 返回加密 403。创建的 `manual.agent` 及其后续修正都用调用方 `device_id`。旧 HTTP 接口仍写历史身份 `"mac"`。
- 历史 `device = "mac"` 的记录照常展示、搜索与整理。今后走设备协议采集的 Mac 记录使用 `mac-<8 位 base32>`。Mac 管理设备可删除和修正历史 `device = "mac"` 的记录。历史记录和活动段的读取筛选 `device=mac` 包含旧 `mac` 和新 `mac-<id>`；指定完整设备 ID 时仍精确匹配。归属、鉴权和同步继续校验完整设备 ID；唯一例外是本机登记的 Mac（`platform=mac`、`local_only=1`）在音频模块与历史 `device = "mac"` 视为同一音频身份，以保证已确认声纹、命名说话人、相邻 10 分钟内的对话分场、试听样本请求、补转写/重认及保留期清理连续不断，不改写已有记录。

上述旧别名用于展示和已有音频连续性。单场总结按 6.5 在入队、落库时分别证实每个根的同机录制归属；历史导入保留原 ID，导入到这台机器本身不授予创作权。

#### 6.10.2 同机时的本机快路

- 本机监听 `127.0.0.1:<port>` 提供 `POST /v1/device`、`GET /v1/device/hello` 和 `GET /v1/device/events`。设备请求仍用 6.2 的 HPKE 信封与相同权限分发。已生成中枢身份时，`hello` 返回 `{ hub_id, v: 1 }`，否则返回 401。
- 只有未过期邀请或至少一台 `local_only=0` 的设备才打开 `0.0.0.0:<lan_port>`。本机登记的设备仅能通过本机监听认证，局域网监听拒绝它们的身份，信箱也不给它们分配地址。
- agent-cli 使用 `agent-link.json` 中的直连地址。本机登记的地址是 `http://127.0.0.1:<port>`，当前有效的 `RA_PORT` 或 `hub.json.port` 可让客户端跟随端口变更。通过 HPKE 校验回复的中枢身份。Mac 采集端使用本机快路并跟随当前配置端口；已知直连地址、Bonjour 或手填地址、中转信箱用于后续远程接入。远程 Agent 身份签发及信箱查询留待后续。

#### 6.10.3 Mac 采集端、插件与音频迁到设备协议

- **统一设备传输层（`CollectorCore/DeviceClient.swift`）**：
  - 基于 macOS 14+ 原生 `CryptoKit.HPKE` 实现 6.1/6.2（DHKEM X25519 / HKDF-SHA256 / AES-128-GCM），单测必须通过 `schema/fixtures/device-envelope.json` 互通向量。
  - Mac 设备私钥存钥匙串（service `tacit`、account `mac-device-key`，经 `/usr/bin/security -i` 从标准输入写入，兼容读取旧 `record-anything`），以读回结果确认。连接元数据存 `<数据目录>/collector-link.json`，本机格式为 `{ hub_id, hub_pk, device_id, mode: "local", addrs: [endpoint 的 origin], relay: null }`。连接文件不含密钥或令牌，详见 6.10.6。
- **采集上传（`HubClient`）**：本机连接文件可用时，经 `DeviceClient` 向当前端口的 `POST /v1/device` 发送 `ingest`。只在发送副本上填中枢分配的 `mac-<id>`，保留记录 ID、加密待发送副本和既有入库记录。没有可用连接文件时沿用持管理令牌的 `POST /v1/ingest`。每批最多 200 条、编码后的请求体最多 4 MiB（设备请求按加密前的 `body` 计算）。只有完整有效的回执才确认并删除待发送副本。设备端点返回 HTTP 401 时，撤下 `collector-link.json`，同批改用旧接口重试，下一次应用启动才重新登记。
- **后续传输**：信箱上传尚未接入，计划每批不超过 640 KiB。设备的信箱令牌使用钥匙串 `tacit` 服务下的 `relay-device-<device_id>` 账户（兼容读取旧 `record-anything`），无头编码机用同名的 `0600` 文件。换信箱时收到 `relay.moved` 原位覆盖。
- **外部插件（`PluginScheduler` + `hub/src/run-plugin.ts`，已实施）**：
  - `run-plugin` 与 `plugin-run` 新增 `--transport stdio` 与 `--device <id>` 参数，不能与 `--hub` / `--token-file` 同用，也不读取本机 `token` 文件。有 `collector-link.json` 时，宿主 `Tacit.app` 以 `--transport stdio --device <mac-id>` 启动插件 runner，无连接文件时沿用 `--hub` 旧路径。
  - 传输格式为逐行 UTF-8 JSONL（单批最多 200 条且编码体积不超过 4 MiB）：runner 向 stdout 输出 `{"type":"ingest","id":<序号>,"records":[...]}`，宿主核对来源白名单（禁止 `manual.*`，内置/扩展插件限定自身来源）并将每条记录的 `device` 设为已登记的 `mac-<id>`，经 `DeviceClient` 发 `ingest`、用 `DeliveryReceipt` 校验回执后，向 runner 的 stdin 回写 `{"type":"ingest_result","id":<序号>,"ok":true,"result":<IngestResult>}` 或失败时的 `{"type":"ingest_result","id":<序号>,"ok":false,"status":<码>,"error":"<固定类别>"}`。
  - `run-plugin` 收到 `status: 503` 按与 HTTP 模式相同的退避序列重试；仅在进程正常退出且全部批次收到完整有效回执后才原子落盘 `state.json` 并清理 `release` 缓冲文件。最后仍向 stdout 输出一行运行摘要供 `PluginScheduler` 展示。
  - 插件子进程不接触设备私钥与管理令牌，且中枢在远端时自动随宿主获得信箱回退能力。
- **音频转写（`AudioCoordinator` + `ra-audio-worker`，已实施）**：
  - 有 `collector-link.json` 时，`AudioCoordinator` 直接经宿主共享 `HostDeviceSession` / `DeviceClient` 调用 `audio.sync` 与 `audio.sync.ack`，并以 `--device <mac-id> --transport stdio` 启动 `ra-audio-worker`（不传 `--hub`，子进程不读取 `token` 或设备私钥）。
  - `ra-audio-worker` 在加载模型前先 `dup` 标准输入输出为私有描述符并将 fd 0/1 重定向到 `/dev/null`（避免原生 C 库日志破坏协议），再以逐行 JSONL 向宿主发出 `{"id":<序号>,"op":"<op>","body":{...}}`，宿主校验 `op` 仅限白名单（`audio.sync`、`audio.embeddings`、`audio.skipped`、`audio.samples`、`audio.lines`、`conversation.relisten.members`、`conversation.relisten.set`、`ingest`；其中 `ingest` 只允许 `source="mac.audio"` 并覆盖 `device` 为 `mac-<id>`），经 `DeviceClient` 发送后回写 `{"id":<序号>,"ok":true,"status":200,"body":{...}}` 或失败时的固定错误类别。
  - 没有 `collector-link.json` 或收到 401 移除回退时，仍沿用原 `--hub` + `token` 路径。重听的能力协商、成员请求、临时收起及最终结果通过同一宿主代理传输。远端先直连，必要时经加密信箱重试同一批次。
- **采集健康上报（`collector.status`，已实施）**：
  - 有 `collector-link.json` 时，采集端通过 `HostDeviceSession` 每 60 秒或在出错（待发送队列降级/丢弃、转写失败增加、hub 忙或发送报错，受 5 秒最短冷却约束）时发送 `op: "collector.status"`，载荷为 `{ time, transcription, outbox_bytes, outbox_dropped, outbox_degraded, hub_busy, queue_peak }`（录音关闭时 `transcription` 显式编码为 `null`）；同时保留本地 `collector-status.json` 供离线诊断与未登记回退使用。
  - 中枢在 `DeviceService` 严格校验字段后按 `device_id` 存入 `distill_state`（`collector_status:<device_id>`，移除设备时删除）；`hubStatus` 优先读取设备上报（优先本机 Mac，其次其他 Mac，按最新时间排序），无上报时回落到 `collector-status.json`，状态页展示保持不变。

#### 6.10.4 查看窗口和设置页走设备协议

- **读路径（已实施）**：通过 `ViewerDataSource`（`HTTPViewerDataSource` / `CachedViewerDataSource` / `AdaptiveViewerDataSource`）统一封装；应用启动或 `local-bootstrap` 写出 `collector-link.json` 后即启动 `ProjectionSync`（窗口或菜单栏面板前台 30 秒、后台 5 分钟轮询，同时订阅 `/v1/device/events`）：
  - **已切到本地 `viewer-cache.db`**：时间线简约档与当天概述（`day`）、侧栏项目列表与项目页一句话概况（`project`）、项目页“正在推进”（`project_context`）、项目页“最近的进展”与事项经过（`day` 本地筛选，跨出 90 天窗口按需走 `timeline.query`）、事项标题与详细版（`thread`）、菜单栏“此刻”（当天 `day` 的最新一段，2026-12-11 起）、桌面小组件快照（`day`，只含当天、不含私密、跨天即删）。
  - **已切到设备协议按需读（仅留内存 LRU，锁屏/关窗调 `clearMemory()`）**：段落原文与单条记录详情（`records.get`）、详细档全天记录、菜单栏近 1 小时活动条/最近记录与原文搜索（`records.list`）、详细档活动段（`history.segments`）、时间线搜索与超 90 天历史（`timeline.query`）、录音整场详情（`conversations.detail`）、记录定位（`timeline.locate`）。本机 `admin` 按需读取私密记录时带 `include_private: true`。
  - **投影失效与回退**：无连接文件或冷启动设备通道不可用时退回 HTTP。收到 401（设备被移除）或 403（角色降级）时清除 `viewer-cache.db` 与小组件快照，401 同时移除 `collector-link.json`，再退回 HTTP。事项详细页“依据”标签（`level=evidence`，下推 `thread` 不含完整 `frame_records` 列表）及超过 30 天已清理的归档事项详情仍按需走 HTTP。
- **写路径与管理操作**：下表除端口修改外均已接入 Mac 的 `HubAPI`，有 `collector-link.json` 时复用设备直连会话，缺少文件时退回原 HTTP。明确收到 401 时执行与投影相同的清理，再用 HTTP 重试。403 显示“当前设备权限不足”，409 和 429 显示中枢的原文。超时或未确认结果的请求不会改用 HTTP 重发。设备请求以 `body` 为参数对象，没有参数时传 `{}`。`?` 表示可选。回复为加密的 `{ status, body }`，除注明的设备专用权限、限额和音频编码外，状态码与响应字段沿用对应 HTTP 接口。单条记录删除使用 `delete`，设备回复 `deleted: 0` 时在 Mac 端保留旧单条接口的 404「记录不存在」。
- **继续使用本机途径**：修改端口（`settings.hub.put`）仍走 HTTP。重启后 Mac 按 `hub.json` 连接新端口，但 `collector-link.json` 的 `addrs` 尚不会更新。AI 工具接入（`/v1/settings/agents`）及不在表内的 HTTP 路径（如健康探针、网页状态页）继续用原接口。数据源和采集端设置、本机日志目录、诊断预览中的本地文件项继续用原来的本机途径。

| 设备 `op` | 对应 HTTP | 参数 | 成功的 `body` |
|---|---|---|---|
| `records.create` | POST `/v1/records` | 1 节记录对象，顶层直传，`source` 为 `manual.*` | 写入回执 `{ accepted, duplicates, rejected }` |
| `delete` | DELETE `/v1/records` | `{ ids }`（1–100 个 ULID），兼容 6.5 的 `device?`，忽略其值 | `{ deleted }`，非管理设备只删自身记录 |
| `segment.correct` | PATCH `/v1/days/:date/segments/:id` | `{ date, id, description, t_start, record_ids }`，旧正式段请求见 4.5 | `{ item }` |
| `segment.delete` | DELETE `/v1/days/:date/segments/:id` | `{ date, id, t_start, record_ids }`，旧正式段请求见 4.5 | `{ deleted }` |
| `segment.exclude` | POST `/v1/days/:date/segments/:id/exclude` | `{ date, id, t_start, record_ids }`，HTTP 请求体只需开始时刻与完整成员 | `{ excluded, invalidation }`，仅管理员 |
| `privacy.forget.preview` | POST `/v1/privacy/forget/preview` | `{ minutes }`，仅管理员 | `{ minutes, from, to, count, selection }` |
| `privacy.forget` | POST `/v1/privacy/forget` | `{ minutes, to, selection }`，仅管理员，沿用跨设备删除限额 | `{ deleted }` |
| `project.remove` | DELETE `/v1/projects/:id` | `{ id }` | `{ removed: true }` |
| `pending.list` | GET `/v1/pending` | — | `{ pending }` |
| `pending.resolve` | POST `/v1/pending/:id` | `{ id, action, name?, target? }` | `{ resolved: true }` |
| `facts.create` | POST `/v1/facts` | `{ kind, text, evidence, thread_id?, project_id?, reason?, supersedes?, valid_at?, confidence? }` | 新 fact |
| `facts.detach` | POST `/v1/facts/:id/detach` | `{ id }` | `{ frames, facts }` |
| `distill.request` | POST `/v1/distill/requests` | `{ kind, from?, to? }`（4.8） | 请求对象，新建 202，已有同类未结束请求 200 |
| `distill.list` | GET `/v1/distill/requests` | — | `{ requests }` |
| `audio.settings.get` | GET `/v1/audio/settings` | — | `{ retention_days }` |
| `audio.settings.put` | PUT `/v1/audio/settings` | `{ retention_days }` | `{ retention_days }` |
| `audio.purge` | POST `/v1/audio/purge` | — | `{ purge_before }`，清理原始音频的时间标记 |
| `speakers.list` | GET `/v1/speakers` | — | `{ speakers }` |
| `audio.sample.get` | GET `/v1/audio/samples/:id` | `{ id }` | `{ mime, data_base64 }`，标准 Base64，保留原 MIME 类型 |
| `status.get` | GET `/v1/status` | — | 中枢状态，查看角色的 `database.file` 为 `null` |
| `diagnostics.get` | GET `/v1/runtime/background?source=hub` | — | `{ source, events, skipped, modified_at? }`，中枢的结构化日志摘要 |
| `operations.capabilities` | GET `/v1/operations/capabilities`（本机采集端） | `{}` | `{recent_events:1}`，采集、查看和管理设备可查询 |
| `operations.publish` | POST `/v1/operations/publish`（本机采集端） | `{events,gaps?}`，本机另带 `device` | `{accepted,gaps}`，按已验证身份落库 |
| `operations.list`、`operations.trace` | GET `/v1/operations` 或其 `:trace_id` 子路径 | 可选查询参数或 `{ trace_id }` | 操作列表或单条因果链，仅管理设备 |
| `diagnostic.case.create`、`diagnostic.case.get` | POST `/v1/diagnostic-cases`、GET `/v1/diagnostic-cases/:id` | 时间范围和类型，或 `{ id }` | 诊断编号或该次预览的完整诊断包，仅管理设备 |
| `runtime.models` | GET `/v1/runtime/models` | `{ limit?, cursor? }` | `{ calls, next_cursor }` |
| `runtime.call` | GET `/v1/runtime/calls/:id` | `{ id }` | 一条模型调用及当前仍保留的输入和输出 |
| `runtime.background` | GET `/v1/runtime/background` | `{ source? }`（`hub` 默认、`distill`、`collector`） | `{ source, events, skipped, modified_at? }` |
| `audit.list` | GET `/v1/audit` | `{ limit?, cursor?, tool? }` | `{ reads, next_cursor }`，沿用 Agent 读取审计 |
| `settings.copy` | GET `/v1/settings/copy`（仅配对查看或管理设备，可直连或经信箱） | `{}` | `{ summary, transcription }`，各项可为 `null`。总结取单场总结所用的 `minute` 档，仅 OpenAI 兼容且有可用 key 时返回 `{ base_url, model, reasoning_effort, key }`。云端转写仅同机 Mac 后台可返回已配置的 `{ preset, workspace_id, base_url, model, key }`。密钥只随加密回执发送，成功读取记入最近操作，日志和回执缓存不保存设置或密钥。 |
| `settings.hub.get` | GET `/v1/settings/hub` | — | `{ port, listen, lan, locked }` |
| `settings.hub.put`（Mac 暂用 HTTP） | PUT `/v1/settings/hub` | `{ port }` | `{ port, restarting }` |
| `settings.models.get` | GET `/v1/settings/models` | — | `{ tiers, config_error, keys, model_keys, revision, providers, openai_presets, tier_info }` |
| `settings.models.put` | PUT `/v1/settings/models` | `{ tiers, credentials?, revision? }`（3.1） | 同 `settings.models.get` |
| `settings.models.local` | POST `/v1/settings/models/local` | `{ base_url }` | `{ models }` |
| `settings.models.catalog` | POST `/v1/settings/models/catalog` | `{ preset }` | `{ models }`，只向已绑定的内置服务取列表，失败时仍返回推荐项 |
| `settings.models.test` | POST `/v1/settings/models/test` | `{ tier, config?, key? }` | `{ ok, ms, provider, model, error }` |
| `settings.keys.put` | PUT `/v1/settings/keys/:provider` | `{ provider, key }` | `{ provider, set: true }` |
| `settings.keys.delete` | DELETE `/v1/settings/keys/:provider` | `{ provider }` | `{ provider, deleted }` |
| `settings.general.get` | GET `/v1/settings/general` | — | 当前值、`defaults`、`ranges` 和 `model_usage` |
| `settings.general.put` | PUT `/v1/settings/general` | 至少一项 `inject_tokens`、`ask_done_days`、`archive_days`、`timeline_polish`、`timeline_overview`、`daily_token_limit` | 同 `settings.general.get` |
| `settings.relay.get` | GET `/v1/settings/relay` | — | 信箱状态 |
| `settings.relay.put` | PUT `/v1/settings/relay` | `{ mode, url?, code? }`（6.8.7） | 信箱状态 |
| `settings.relay.test` | POST `/v1/settings/relay/test` | `{ url }` | `{ tacit_relay, limits }` |
| `devices.list` | GET `/v1/settings/devices` | — | `{ hub_id, current_device_id, lan, pairing, devices }` |
| `devices.pairing.create` | POST `/v1/settings/devices/pairing` | `{ role?, viewer? }`（6.11.2） | `{ uri, expires_at }` |
| `devices.pairing.cancel` | DELETE `/v1/settings/devices/pairing` | — | `{ ok: true }` |
| `devices.remove` | DELETE `/v1/settings/devices/:id` | `{ id }` | `{ deleted: true }` |
| `devices.rename` | PUT `/v1/settings/devices/:id/name` | `{ id, name }` | `{ id, name }` |
| `devices.role.update` | PUT `/v1/settings/devices/:id/role` | `{ id, role, manage_shared? }`（6.11.2，手机独立授权见 6.9.6） | `{ id, role }` |

段改写和删除在本机 HTTP、直连设备和中转信箱共用同一套事务内确认。远程设备沿用其共享日页可见范围，按原文实时切出的往日基本草稿限最近 29 个往日。收到 `409` 时重新读当前段。新的请求重放已删除的段返回 `404`。同一加密信封的回执处理沿用设备协议。

- 日期为有效的 `YYYY-MM-DD`。设备 ID 采用 6.2 格式，provider 只接受 `anthropic` 或 `openai-compatible`。段 ID 支持字母、数字、下划线、冒号、点和连字符，最长 200，单独的 `.` 和 `..` 非法。其余路径 ID 支持字母、数字、下划线和连字符，最长 128。多余参数、非法字段、无效路径参数和未登记的 op 返回 400（角色越权优先返回 403）。
- `records.create` 和原 HTTP 写入一样在入库阶段校验。普通记录的格式错误返回 200 和含逐字段错误的 `rejected` 回执。带逐句修正元数据的记录按第 3 节返回对应状态。
- 管理身份允许表中所有操作。采集和查看身份的 `delete` 仍按 6.5 处理。查看身份另可调用 `status.get` 和 `diagnostics.get`。直接授予 `admin`、移除或降级最后一台管理设备沿用 6.11.2。目标不存在通常为 404，段成员变化或最后一台管理设备保护返回 409，删除限额为 429，设置和信箱的服务错误沿用原接口，如 502、503 或 507。
- 经信箱的完整 UTF-8 JSON 回复（包括 `status`、`body` 以及音频 Base64 编码的开销）最多 **640 KiB**，超出返回 413。可缩小查询范围或改用直连。经信箱修改端口时，中枢先将成功回复写入下行信箱，再退出重启。音频样本和模型调用详情不进入回复缓存。Mac 将试听样本解码为内存中的音频数据，交给原有的波形显示和播放器。中枢的结构化日志通过 `diagnostics.get` 获取，运行记录页的整理、采集结构化日志通过 `runtime.background` 获取。
- `diagnostics.get` 复用中枢的脱敏后台日志接口。`audit.list` 是 Agent 读取审计。完整安全审计由本机接口提供，安全事件提示另有管理设备 op（6.11.4）。

#### 6.10.5 AI 工具接入（MCP）

- `agent.now`、`agent.get`、`agent.search`、`agent.timeline`、`agent.context`、`agent.append`、`agent.import` 沿用 4.6 的字段和返回。原查询参数平铺在设备操作的 `body` 中，`limit` 可传整数或数字字符串。追加和导入参数同样平铺，加上 `tool`。沿用 6.11.1 矩阵，只允许 `agent`、`admin` 直连调用（2026-11-24 起不再给 `view`）。导入还要求 `local_only=1`。两种角色走 `agent.*` 都读不到私密原文，管理设备在 App 里查看私密原文仍按 6.9 的规则执行。中枢审计的 `args.agent_device` 来自已验证的设备身份。
- `agent.status`、`agent.tasks` 和 4.6 的五个操作同样平铺参数，只允许 `agent`、`admin`。旧中枢不认识它们，`tasks` 和操作一样按“中枢版本旧”提示。
- 暂停和恢复由命令经系统通知交给本机应用。通知名 `user.uid.<uid>.top.jinso.tacit.command.<dev>.<ino>`，后两段是数据目录的设备号和 inode。64 位状态值的低 8 位是动作（1 立即上报状态，2 暂停 1 小时，3 暂停到明天，4 恢复，5 打开“删除最近的记录”），其余是本次随机编号。应用做完后重写 `collector-status.json`，`lastCommand: { id, result }` 的 `result` 为 `done`、`refused`（暂停是用户自己按的）、`not_ready`（还没完成首次设置）或 `unavailable`（打不开删除面板：这台 Mac 无权删当前后台的记录，或后台没有运行）。动作 5 的 `lastCommand` 另带 `minutes`，是面板上能选的几档分钟数，命令原样转告。暂停期间文件另有 `pausedUntil` 和 `pausedByCommand`。
- 命令只把应用对动作 1 的当场答复当作现在的状态。没有答复时看上次状态里的 `pid`：进程已退出才报 `not_running`，否则报 `unknown`，上次的状态放进 `last_known` 并附时间，`pause`、`resume`、`open forget` 一律不执行。系统通知服务本身连不上（只在沙箱里出现）时，`reason` 写明要在沙箱外重跑。
- `tacit://` 链接只用来显示内容：`timeline?date=YYYY-MM-DD[&record=<id>]`、`task?id=`、`project?id=`、`record?id=`。参数多一个、少一个或格式不对都忽略。
- `agent.context` 可加 `remote`（已归一化的仓库标识）。`cwd` 按发起查询的客户端识别 Windows 盘符、UNC 或 POSIX 绝对路径，适用于项目查询、限定项目的检索、时间线、事项和离线审计。中枢优先按 4.7 比对同类路径，跨系统时不探测本机工作树。未找到时，仅采用唯一匹配的 `remote`。MCP `project` 在本机用 `git config remote.origin.url`（限时 800 ms）取 remote：保留主机和仓库路径，舍弃凭据、查询参数、默认端口和末尾 `.git`，如 `github.com/acme/sunny-ledger`。中枢识别项目时将该标识记到项目 `keys.remotes`。旧客户端传 `cache: true` 时收到已有事项摘要及 `cache` 字段。待整理依据只随实时查询返回。
- `agent.audit_sync` 接收 `{ entries: [{ id, at, tool, session?, cwd, project_id, result_ids, cached: true }] }`，最多 500 条。客户端为每条记录生成 ULID `id` 并在重试中复用，`at` 用 UTC ISO 时间，`project_id` 和 `result_ids` 为 ULID，`cwd` 为绝对路径。服务端按 ID 去重，成功返回 `{ accepted }`，重复项也计入确认条数。入库为 `kind=context`，`args` 含 `cached: true` 和调用设备，`bytes=0`，无响应正文。

**离线缓存已撤下**（2026-11-27）：它只为会话开始时带入服务。客户端不再写 `agent-context-cache/<scope>/*.enc`，每次直连成功后删掉残留的项目摘要文件；`audit/` 下尚未补报的旧离线审计照旧用 `agent.audit_sync` 补报。

**MCP 主动查询**（含 `project`）。每次直连请求限时 10 秒，查询与追加均使用实时结果。连不上时提示“当前无法连接 Tacit 中枢”。旧 HTTP 回退见 6.10.6，信箱传输待实现。

**本机缓存格式**。根目录为数据目录下的 `agent-context-cache/`，每个 `<hub_id>-<device_id>/` 子目录有 `<project_id>.enc` 和 `audit/<entry_id>.enc`。文件为 `0x01 | 12 字节随机 nonce | 16 字节 GCM tag | 密文`，以独立的 32 字节 AES-256-GCM 密钥加密。AAD 是 UTF-8 的 `tacit:agent-context:v1:<hub_id>-<device_id>:<相对文件名>`。项目文件明文结构为 `{ project_id, text, cache: { keys, ignored_repos, result_ids, synced_at } }`，审计文件为一条 `entries` 元数据。Mac 的密钥放在钥匙串 `tacit` 服务下（兼容读取旧 `record-anything`），账户 `agent-context-cache-key`，其他系统用数据目录下同名的 `0600` 文件。密钥按 64 位十六进制字符保存。

#### 6.10.6 本机登记与迁移期间老版本共存

三个接口只在本机监听接受 `127.0.0.1` Host 和管理 Bearer token。公钥是 32 字节 X25519 公钥的无填充 base64url，客户端应在请求前生成密钥并保存私钥。

| 方法 | 路径 | 请求体 | 成功返回（HTTP 200） |
|---|---|---|---|
| POST | `/v1/settings/devices/local-bootstrap` | `{ mac_pk, agent_pk }`（两把不同公钥） | `{ mac_device_id, agent_device_id, hub_id, hub_pk, endpoint }` |
| POST | `/v1/settings/devices/local-agent` | `{ agent_pk }` | `{ agent_device_id, hub_id, hub_pk, endpoint }` |
| POST | `/v1/settings/devices/local-windows` | `{ device_id, windows_pk }` | `{ windows_device_id, hub_id, hub_pk, endpoint }` |

- `hub_pk` 同为 X25519 公钥的无填充 base64url，`endpoint` 为完整的 `http://127.0.0.1:<port>/v1/device`。
- `local-bootstrap` 同一事务创建 `mac-<id>`（`admin`）和 `agent-<id>`（`agent`）。两行均为 `local_only=1`。若 `agent_pk` 已属于一台本机 Agent（`platform=agent`、`role=agent`、`local_only=1`），且没有 Mac 的 `bootstrap_agent_id` 指向它，新的 `mac_pk` 可创建 Mac 并与该 Agent 关联。同一对公钥重试时返回已登记的两台设备 ID。其余单边匹配、不同登记或公钥已由其他设备占用返回 409。
- `local-windows` 把 Windows 采集端已有的设备号 `win-<8 位 base32>` 登记为本机 `admin`（`platform=windows`、`local_only=1`），这样升级前的记录仍归在同一台电脑下。Windows 在本机后台可用后登记，后台换了端口再登记一次；同一设备号和公钥重试返回原 ID；设备号或公钥已被其他设备占用、或设备号曾经发给别的设备时返回 409，Windows 不再重试，直到后台换了端口。
- `local-agent` 单独创建本机 Agent，供 `agents install --yes` 在 Tacit.app 尚未登记时使用。已登记的本机 Agent 公钥（包括双登记里的 Agent）返回原 ID，其他设备的公钥返回 409。写入 `security_audit` 的事件为 `device.local_register`，包含创建和冲突结果。
- 无效 JSON、公钥编码错误或不可用的 X25519 公钥返回 400，缺失或无效令牌返回 401，受限令牌或本机监听上用 `localhost` Host 返回 403，其他 Host 返回 421。局域网监听上的登记路径返回 404。中枢忙时返回 503。
- agent-cli 在数据目录中读取 `agent-link.json`，JSON 为 `{ hub_id, hub_pk, device_id, address }`，`address` 是 `endpoint` 的 origin，不含路径。Agent 私钥是 32 字节十六进制值。macOS 经系统 `/usr/bin/security -i` 从标准输入写入服务 `tacit`、账户 `agent-device-key`（兼容读取旧 `record-anything`），其他系统写数据目录下同名 `0600` 文件。文件中没有管理令牌。正式安装 Claude Code 或 Codex 接入时，如果没有连接文件，先登记再写工具配置。预览和卸载只处理工具配置。
- 已登记的 Claude Code / Codex 新进程走设备协议。没有连接文件的进程、仍运行的旧版 MCP 以及 Claude Desktop 沿用 4.6 的 `agent-token` 路径。旧版采集端和本机网页继续使用原 HTTP 接口。
- Tacit.app 启动后，有本地管理令牌且尚无 `collector-link.json` 时，先检查本机中枢健康，再读取已存的两把私钥；缺哪一把就生成、写入并读回确认。已单独登记的 Agent 和中途退出留下的私钥都可复用。登记成功时先原子写入 `agent-link.json`，再原子建立 `collector-link.json`（格式见 6.10.3）。两份文件权限均为 `0600`，拒绝符号链接。中枢未就绪或返回 503 时稍后重试，期间沿用旧上传接口。409 时只记固定类别 `key_conflict`，保留钥匙串和既有文件，本次运行继续走旧接口。

#### 6.10.7 后续迁移

1. 在日常使用中验收 Mac 的录音、插件、纠错及设置。查看窗口读写、音频与插件宿主代理、采集状态上报均已接入，合成数据验收见 6.10.3–6.10.4。
2. 验证已安装的 Claude Code / Codex 在线、超时和离线场景。远端 Agent 签发、通过信箱查询、独立部署及兼容接口下线安排留待后续。

---

### 6.11 设备权限分级与中枢独立部署（中枢权限、删除限额和安全审计已实施）

为中枢搬离本机 Mac（放到另一台 24 小时在线的 Mac 或用户自己的 Linux/Docker 服务器）补齐三项前置条件：设备权限分级、非钥匙串密钥存放与远程认证、只走 API 的模型及高危操作风控。

#### 6.11.1 三级设备权限（与独立 `agent` 身份）

库升级到 `user_version = 16`。设备角色为 `collect`、`view`、`admin`、`agent`，默认 `collect`。v15 中 `viewer=1` 的设备迁为 `view`，其余迁为 `collect`，本机旧的管理令牌不对应设备身份。旧 `viewer` 列仅为迁移保留，新代码不再读写。Mac 设置的设备区显示采集／查看／管理三级权限。本机 `agent` 身份签发已由 6.10.6 提供。

| 操作类别 | `collect`（采集） | `view`（查看） | `admin`（管理） | `agent`（AI 工具） |
|---|---|---|---|---|
| 上传/删除/修正**本设备**记录（`ingest`、`delete` 限本设备、`sync*`、`audio.*`、`conversations*`、`collector.status`、`relay`） | 允许 | 允许 | 允许 | 禁止 |
| 拉取整理结果（`projection.pull/ack`、`events.subscribe`） | 禁止 | 允许（全部非私密实体） | 允许（全部非私密实体） | 仅 `project_context` |
| 按需读取非私密原文与搜索（`records.get/list`、`history.segments`、`conversations.detail`、`timeline.*`） | 禁止 | 允许（不含 `private` 正文） | 允许 | 禁止（走 `agent.*`） |
| 按需读取项目页待整理原文（`project.evidence`、`project.evidence.get`） | 禁止 | 允许（仅公开记录及公开修正） | 允许（仅公开记录及公开修正） | 禁止（走 `agent.*`） |
| 按需读取 `private` 原文（`records.get/list`、`history.segments`、`conversations.detail` 的 `include_private: true`） | 禁止 | 禁止显式请求 | 直连与本机快路允许，经信箱禁止 | 禁止（`agent.*` 也不返回私密原文，见 4.6） |
| AI 查询与追加（`agent.now/get/search/timeline/context/tasks/status/append/audit_sync`） | 禁止 | 禁止（2026-11-24 起） | 允许，查询不含私密记录 | 允许，查询不含私密记录 |
| AI 替用户操作（`agent.task_status/project_rename/summarize/pause/resume`，见 4.6） | 禁止 | 禁止 | 允许，不能动含私密依据的项目和事项 | 允许，不能动含私密依据的项目和事项 |
| 跨设备编辑与纠错（`records.create`、`segment.correct`、`facts.*`、`pending.*`、`distill.request/list`） | 禁止 | 禁止 | 允许 | 禁止 |
| 补整理今天（`timeline.catch-up`，见 6.9「Android 查看端」） | 禁止 | 允许（只限中枢的今天，每台 30 分钟一次） | 允许 | 禁止 |
| 现在整理（`timeline.organize-now`，见 6.9「Android 查看端」） | 禁止 | 允许（只限中枢的今天，每台 5 分钟一次） | 允许 | 禁止 |
| 跟着现在整理（`timeline.organize-status`） | 禁止 | 允许（只读 organize_now 请求） | 允许 | 禁止 |
| 跨设备删除与移除项目（`delete` 任意设备、`segment.delete`、`project.remove`） | 禁止 | 禁止 | 允许（真删按 6.11.4 限流） | 禁止 |
| 状态查看（`status.get`、`diagnostics.get`） | 禁止 | 允许（只读概况） | 允许（完整） | 禁止 |
| 设置、密钥、审计、设备管理（`settings.*`、`devices.*`、`runtime.*`、`audit.list`、`settings.security-events.*`、`audio.settings.*`、`audio.purge`、`speakers.list`、`audio.sample.get`） | 禁止 | 禁止 | 允许 | 禁止 |

- 权限校验统一在 `DeviceService.dispatch` 入口执行（基于信封解开后已验证的 `device` 对应数据库中的 `role`），越权一律返回加密的 `status: 403`（`{ "error": "当前设备权限不足" }`）并写入安全审计。已实现的设备 op 包括 6.5、6.9 的读写操作、6.10.5 的 Agent 直连操作，以及 6.10.4 的全部查看窗口 op。`agent` 的拉取只含 `project_context`，订阅只提示该类变更。私密原文只在中枢内存中生成回复，查看端的内存展示与清理待接入。

Android 查看设备对共享段的 `segment.correct/delete` 返回 `403`。该设备自己采集的原文继续通过本设备的修正和删除协议同步。

本机认声和阅读自己录制的对话不需要查看权。混合段里的其他设备原文仍按当前角色鉴权；撤回查看权时清除其远端详情，包括已经打开的页面。本机已有的删除、修正和退出标记不随连接撤销。

#### 6.11.2 权限授予与变更流程

- 本机管理接口 `POST /v1/settings/devices/pairing` 接收 `{ role: "collect" | "view" | "admin" }`，缺省为 `collect`。兼容一版旧入参，未传 `role` 时 `viewer: true` 等同于 `role: "view"`，显式 `role` 优先。邀请 JSON 与成功配对回复都带 `role`。采集与查看邀请 10 分钟有效，管理邀请 5 分钟有效。中枢只采用邀请锁定的角色，忽略配对请求自报权限。Android 使用管理邀请返回 403。管理设备也可用 `devices.pairing.create` 签发邀请。Mac 设置里添加手机申请查看权限（2026-11-24 起，此前为采集），添加另一台 Mac 可选择查看或管理，生成管理邀请前需二次确认。
- `devices.rename` 仅供管理设备修改本机、其他电脑或手机的显示名。名称去掉首尾空白后须为单行可见文字，沿用配对时的 200 个 UTF-16 代码单元上限。两端从 `devices.list` 读取同一个名称。设备编号、权限、密钥及记录归属不变，AI 工具身份不能改名。
- `devices.role.update { id, role }` 和 `devices.remove { id }` 仅允许管理设备调用。管理设备可以降权，或把 Mac 从 `collect` 升为 `view`。直接授予 `admin` 仅能通过本机的 `PUT /v1/settings/devices/:id/role` 或 CLI 完成。独立部署时使用 `bun hub/src/cli.ts pair --role admin` 签发首台管理邀请。
- 降为 `collect` 时，同事务清除该设备的投影视窗、游标和待投递回执，持久排入仅该设备可取的重置。已有订阅收到紧急提示后断开；随后直连 `projection.pull` 只返回 `{ kind: "projection.reset", reset: true, changes: [], cursor: 0, more: false, epoch, server_time }`，无须确认。经信箱先撤掉旧推送及原文回执，再投递加密 `projection.reset`。此角色不能读取原文或确认投影。新的 `collect` 设备没有待清缓存，拉取照常返回 403。
- 设备 op 和本机 HTTP 都拒绝移除或降级最后一台 `admin`，返回 409「不能移除最后一台管理设备」。本机 CLI 直接操作数据库，提供 `devices list`、`devices set-role <device_id> <role> [--force]`、`devices remove <device_id> [--force]`。仅本机 CLI 的 `--force` 可绕过最后一台保护。6.1 的中枢密钥更换仍会撤销旧身份。

#### 6.11.3 中枢独立部署：密钥存放、远程认证与只走 API 模型（已实施）

- **统一密钥后端（`hub/src/secrets/`，`SecretStore` 接口，2026-11-23 已实现）**：
  - 接口（同步）：`read(account)`（不存在返回 `null`，读不出来抛错）、`has`、`write`（覆盖）、`create`（只在不存在时写入，返回是否由本次创建）、`remove`。失败一律抛 `SecretError`，只带固定类别（`reason`）和启动诊断用的 `code`：根密钥与 `secrets.enc` 的问题为 `master_key_unreadable`，其余为 `secret_unreadable` / `secret_write_failed` / `secret_invalid`；消息不含密钥、账号名或路径。
  - 账号名白名单：`db-key`、`device-key`、`provider:<小写名称>`、`relay-space-<22 位空间编号>`，以及仅 `keychain` 后端可用的 `agent-device-key`、`agent-context-cache-key`、`audio-key-hex`（音频密钥只属于 Mac 采集端和本机钥匙串，`sealed-file` 一律拒绝）。其他名字、路径穿越写法一律拒绝；写入时再按账号检查值的格式（十六进制密钥、可见 ASCII 的 API key、信箱令牌）。
  - **后端选择**：环境变量 `RA_SECRET_BACKEND=keychain|sealed-file`；不设时 macOS 用 `keychain`，其他系统用 `sealed-file`，写错值直接报错。
  - **`keychain`（Mac 默认）**：只经 `/usr/bin/security`，service `tacit`（读时回退旧 `record-anything` 并尽力复制到 `tacit`、不删旧条目，删除时双删），账号名同上；写入走 `security -i` 从标准输入读命令，密钥不出现在进程参数里，以读回为准确认（`-i` 的退出码不可靠）；`create` 不带 `-U`，不会覆盖已有条目（数据库密钥、设备密钥靠它防并发覆盖）。
  - **`sealed-file`（服务器）**：
    - 根密钥 32 字节，来自数据目录**之外**的文件（`RA_MASTER_KEY_FILE`，必须绝对路径，如 Docker secret `/run/secrets/tacit_master_key` 或 systemd `LoadCredential`）。内容为 64 位十六进制（可带换行）或 32 字节原始内容。启动硬校验：必须是普通文件；权限不能有组或其他用户位（只允许 `0400`/`0600`）；字面路径和解开符号链接后的真实路径都不能落在 `RA_DATA_DIR` 内。仅开发测试允许 `RA_MASTER_KEY`（64 位十六进制），使用时向标准错误输出一行告警（不含密钥）。两者都没有则失败，**根密钥永远由运维提供，中枢不会生成**。
    - 其余全部密钥合并成一份内容，经 HKDF-SHA256（信息串 `tacit-hub/secrets.enc/v1`）从根密钥派生出文件密钥，用 AES-256-GCM 整份加密，保存在 `<数据目录>/secrets.enc`（`0600`）。文件格式：4 字节头 `TSE1`（同时作 AEAD 附加认证数据）+ 12 字节随机数 + 密文 + 16 字节认证标签；明文是 `{"v":1,"entries":{账号:值}}`，账号名和条目数量也不外露。（与最初草案“按条目名分别派生子密钥”的出入：整份加密能在条目为空时也验出错的根密钥，且不暴露信箱空间编号等条目名；仍满足运行期远程更新模型 API Key、动态轮换信箱令牌。）
    - 写入：读-改-写期间持有 `secrets.enc.lock`（`serve` 与 `distill` 两个进程都可能写；超过 30 秒的锁视为崩溃遗留，等待超过 5 秒报错），同目录临时文件 + `fsync` + 原子替换，任何时刻磁盘上都是完整的旧文件或新文件；写入失败清掉临时文件。
    - 启动保护同 Mac：若 `secrets.enc` 已存在但根密钥缺失或解不开（错根密钥、被截断或篡改），立即以 `master_key_unreadable` 退出；数据库已存在而 `secrets.enc` 里没有 `db-key` 时以 `db_key_missing` 退出。任何一种都**绝不生成新密钥**，也不改动 `secrets.enc`。为沿用 Mac 端启动诊断的固定类别表，`serve` 把 `master_key_unreadable` 记为 `db_key_unreadable`，具体 `reason` 只出现在命令行输出的类别里。
    - `bun hub/src/cli.ts keys export` 在这个后端下只输出备份指引，不打印任何密钥：根密钥文件与数据目录必须分开备份、存放在不同地方，“丢了根密钥无法恢复”，并列出 `db-key`、`device-key` 是否已在 `secrets.enc` 里。新增 `bun hub/src/cli.ts keys import-db-key`，从标准输入读入原 `db-key` 并在已有 `history.db` 时先做只读解密校验，再写入当前后端，不回显密钥、不覆盖已有不同密钥。
- **远程查询认证与网络暴露（2026-11-23 已实现）**：
  - 独立部署模式（`RA_HUB_MODE=server`，非 macOS 默认启用）下：
    - **关闭** `127.0.0.1` 本机明文管理/网页端口；仅显式传 `--local-status-port <port>` 时绑定 `127.0.0.1:<port>` 供 SSH 隧道排障，**绝不在 `0.0.0.0` 暴露任何 Bearer token 管理接口**。
    - 设备端口（默认 `0.0.0.0:47824`，可经 `RA_LAN_PORT` 或 `hub.json` 的 `lan_port` 修改）常开，只提供 `GET /v1/device/hello`、`POST /v1/device` 与 `GET /v1/device/events`。设备 op 补齐了 `status.get`（`admin` 返回完整状态，`view` 隐藏本机数据库路径）。
    - 支持放在 Caddy / Nginx / Cloudflare Tunnel / Tailscale 反向代理之后：应用层已有 HPKE 端到端加密与 X25519 双向认证，反向代理看不到明文也不能伪造请求；公网直连建议前置 HTTPS 保护元数据。
    - 远程 AI 工具（MCP）一律通过独立 `agent` 设备身份经 `POST /v1/device` 认证，复用 6.10.5。
- **只走 API 的模型（2026-11-23 已实现）**：
  - `RA_HUB_MODE=server`（及全部非 macOS 平台）下禁用 `claude-cli` 与 `codex-cli`：
    - `GET /v1/settings/models` 仅返回 `anthropic` 与 `openai-compatible`；
    - `PUT /v1/settings/models` 与 `POST /v1/settings/models/test` 拒绝 CLI 提供方（返回 `400`「远端后台只支持 API 模型」）；
    - 无 `models.json` 时不再回退到 `claude-cli`：`GET /v1/settings/models` 返回 `tiers: null` 与非空 `config_error`；`createLLM` 与 `distill` 按同一规则返回 `config_error` 并暂停模型整理（切片草稿照常运行），状态接口在 `distill.config_error` 与 `distill.paused_reason` 中写明原因，配好 API 模型后自动恢复。
    - 本地/局域网模型（如服务器上同机跑 Ollama）仍可通过 `openai-compatible` 接入；`POST /v1/settings/models/local` 仍限制为中枢本机 loopback 地址以防 SSRF。
- **部署、CLI 引导与时区（2026-11-23 已实现）**：
  - 仓库提供 `hub/Dockerfile`（基于 `oven/bun:1.4.4-alpine`，非 root `bun` 用户运行，含 `tzdata`）与 `.dockerignore`，部署说明见 `docs/zh/server-deployment.md`。
  - CLI `bun hub/src/cli.ts run [--local-status-port <port>]` 启动前先做密钥与数据库硬校验，再同时拉起并托管 `serve` 与 `distill` 两个子进程，转发 `SIGTERM`/`SIGINT` 并等待退出，任一子进程异常退出按退避重启（1s 起步、翻倍、上限 60s）。
  - CLI `bun hub/src/cli.ts pair --role <collect|view|admin> [--relay <url>]` 复用 `DeviceService.createPairing` 在数据库中持久化一次性邀请（`admin` 5 分钟、`collect`/`view` 10 分钟），供运行中的 `serve` 直接核验；与原文差异：仓库未引入终端二维码依赖，当前仅向 stdout 输出 `tacit://pair?d=...` 链接，不新增额外依赖。
  - 独立部署须显式设置时区（`TZ` 环境变量或 `hub.json` 的 `timezone` 字段，读取时校验为合法 IANA 时区名）；两者都未设置且检测到进程时区为 UTC 时，启动时向 stderr 输出一行告警，状态接口在 `timezone.warning` 给出提示（Mac 设置页展示待接入）。

#### 6.11.4 远程删除和权限变更的风险控制

1. **远程删除限流与熔断**：
   - 远程设备（`local_only=0`）通过设备 op 真删**其他设备**的原始记录时共用全库滑动窗口，包括 `delete` 和 `segment.delete`。按实际删除的其他设备记录及其连带修正计数，同一条只计一次；删除本设备自己采集的记录不计入，经 6.4 证明是同一部手机时含它旧身份上传的记录（密钥泄露也只波及这台设备自己的数据，手机等采集端的删除不会被共享额度拦下）。每分钟最多 **200 条**、每 24 小时最多 **1,000 条**，重启或更换设备不清零。超出时整批不删，返回加密 `429`（`{ "error": "远程删除达到安全上限，请在中枢本机执行或稍后再试" }`）。
   - 本机登记设备（`local_only=1`）和旧本机管理接口不占远程限额。本机登记设备与中枢同机，原本即可使用本机管理令牌操作。远程限额防的是远程设备密钥泄露。
   - `segment.delete { date, id, t_start, record_ids }` 按 4.5 重算并复核整段原文，再核对额度。成员变化返回 `409`，超额返回 `429`，两种情况都不删除原文。成功回执的 `deleted` 含连带修正。 `project.remove` 只解除归属，保留原始记录，无删除计数。
   - `segment.exclude` 按中枢日期、段 ID、绝对开始时刻和确认时的成员核对，草稿按当前切段结果核对。成员已变或无法唯一定位返回 `409`。确认后以原始记录根 ID 保存排除状态，同事务撤下相关日概述、事项、项目及录音总结，并发送派生缓存失效通知。后续修正继承排除状态。原有原文读取权限与用户手动标记的公开原话照旧。共用同一原文的其他段也受影响。
2. **安全审计表（`security_audit`）**：
   - 新增持久化审计表 `security_audit(id TEXT PRIMARY KEY, at TEXT NOT NULL, actor_device TEXT, action TEXT NOT NULL, target TEXT, ok INTEGER NOT NULL, detail_code TEXT)`（不含任何记录正文），定期清理超过 **90 天** 的事件。本机管理令牌可读 `GET /v1/settings/security-audit`，返回 `{ events }`（最近 200 条）。
   - 记录事件：`pair.create`、`pair.complete`、`device.local_register`、`device.remove`、`device.role_change`、`key.set`、`key.delete`、`relay.change`、`remote.delete`（仅记条数，用成功事件计算限额）、`local.delete`（仅记本机设备实际删除条数）、`auth.denied`（403 越权，记录已知操作名，未登记的名称记为 `unknown_op`）。事件不含原文、凭据、信箱 URL 或邀请内容。
   - v18 在审计行持久化操作者是否为远程设备（`local_only=0`），设备移除后仍可识别。升级时回填目前仍能识别的历史远程设备。成功配对的操作者是完成配对的新设备。
   - 成功的远程管理设备配对、设备权限变更和模型密钥设置（`key.set`）会在管理 Mac 的时间线顶部逐条提示。排除该 Mac 自己发起的操作、本机登记设备的操作、以及本机 HTTP 和 CLI 操作。无系统通知。
   - 本机管理 HTTP `GET /v1/settings/security-events` 或管理设备 op `settings.security-events.list {}`，返回最近 200 条符合条件的未确认事件 `{ events: [{ id, at, action }] }`，最新在前。
   - 本机管理 HTTP `POST /v1/settings/security-events/:id/ack` 或管理设备 op `settings.security-events.ack { id }`，返回 `{ ok: true }`。ID 为审计事件的 UUID。事件不存在或对调用方不可见时返回 404。确认在所有管理设备上生效，可重复调用。确认表 `security_event_acknowledgements` 只存事件 ID 和确认时间，随原审计行过期清理。
3. **测试与上线前验收门槛**（对应 `docs/design.md` 2.1）：
   - 涉及远程删除、权限分级与 `sealed-file` 密钥的代码上线前，必须在真实跨进程/跨主机（或容器）测试环境看到完整实测结果：验证 403 越权拦截、删除后已下推缓存与小组件清除、限流 429 触发、最后一台 `admin` 保护、以及拔掉根密钥后拒绝建新库。

#### 6.11.5 独立部署注意事项

- 单机 Mac 用户继续使用钥匙串与本机自动启动中枢；独立部署到 Linux/Docker 服务器时，按 [服务端部署说明](zh/server-deployment.md) 准备数据目录之外的只读根密钥文件（`RA_MASTER_KEY_FILE`），并与数据目录分开备份。
- 中枢启动时校验根密钥路径不得位于 `RA_DATA_DIR` 内；丢失全部 `admin` 设备时可在服务器本机通过 `bun hub/src/cli.ts pair --role admin` 重新签发管理邀请。
- 公网环境建议前置 Tailscale / WireGuard / HTTPS 反向代理或使用中转信箱，避免直接暴露设备端口的访问时序元数据。

### 6.12 Mac / Windows 连接远端后台与经信箱上传

Mac 和 Windows 均可在「设置 › 后台服务」粘贴服务器或另一台电脑签发的邀请链接。切换后，新记录发往远端，本机既有记录按下述范围做一次可续传的导入，同时保留切换前的本机加密库以便切回。远端电脑可经 6.8 的信箱上传，同机模式继续走本机快路。Windows 端复用同一 `hub-binding.json` v1、`remote-<hub_id>/collector-link.json`、`remote-<hub_id>/agent-link.json` 和设备协议 v1（设备 ID 为 `win-<8 位 base32>`，来源含 `windows.screen`、`windows.browser`、`windows.audio`、`windows.wechat`，设备私钥和信箱令牌经当前用户 DPAPI 加密存放在 `remote-<hub_id>/`，查看投影缓存以 `viewer-cache.enc` 加密落盘，插件与音频转写子进程走 `--transport stdio`）。本节接在 6.9–6.11 后；`server-deployment.md` 第 6 节的整库搬迁仍适合需要保留既有整理结果的场景。

**本轮边界**。远端桌面断网时按 6.12.6 工作。跨来源整理、完整详情和共享改删依赖中枢。手机断开时原后台尚未签收的待删不保证最终送达。

#### 6.12.1 设置向导

| 步骤 | 界面 |
|---|---|
| 1. 选择连接 | 「后台服务」显示「这台 Mac」，提供「连接远端后台」。粘贴「配对链接」后显示链接中的服务名称、地址和有效期，点「检查连接」。只接受管理邀请用于整机切换；拿到其他邀请时显示「请使用有管理权限的配对链接」。管理员在服务器签发链接，Mac 侧全程在设置中操作。 |
| 2. 确认目标 | 显示经过认证的服务名称及「直连」或「通过中转信箱」。直连按上次成功地址、邀请地址、同身份的 Bonjour 地址、手填地址依次探测；无可达直连才用临时信箱。无直连且没有可用信箱时给出「找不到远端后台」，可填可达地址后重试。过期或用过的链接提示粘贴新链接。信箱 PUT 成功时只显示「正在等待远端后台确认…」。 |
| 3. 确认切换 | 显示准备上传的条数、留在本机的私密记录数和备份位置。已配对手机仍连旧后台时，显示受影响设备及「这些设备需要在远端后台重新配对」，让用户确认再继续。确认前可取消并继续使用这台 Mac；取消后清理此次临时凭据和未使用的配对，遇到最后一台管理设备保护时提示由服务器管理员处理。 |
| 4. 同步历史 | 显示「已确认 X / Y 条」、其中「已存在」「已跳过」「需要处理」的数量，另显示新记录等待保存数。「暂停同步」「继续同步」只控制历史导入。断网显示「等连接恢复后继续」，关窗、退出或重启后从上次确认处继续。 |
| 5. 使用远端 | 「后台服务」显示「已连接到〈服务名称〉」和当前通道，使用原生「详细状态」。可处理失败项、配 API 模型或点「切回这台 Mac」。记录同步和整理分别显示进度；模型没配好时显示「记录已保存。设置模型后开始整理」。仅信箱可用时，提示「AI 工具需要直接连到远端后台」，并说明需要直连的操作。 |

`tacit://pair` 沿用 6.4/6.8。Swift 复用邀请解析及 HPKE，检查版本、期限、地址、公钥和 `hub_id` 的绑定，校验回执中的 `hub_id`、`mac-…` 和实际角色。须通过认证回执才把候选连接标为可用；`hello` 只用于探测。禁止跨 origin 重定向。公网入口推荐 HTTPS；私网允许显式填 HTTP，应用层仍走 HPKE。`pair` 支持可选 `--address <origin>` 供容器端口映射、反代或私网域名使用。链接、一次性码和临时令牌不写日志；必要的待恢复密文或凭据只在加密存储中留至邀请到期。配对消费后按原邀请、请求公钥和有效期保留短期结果，直连丢回执时允许原请求者读回原设备 ID，避免跨通道重试烧掉一次性邀请或留下重复设备。

#### 6.12.2 切换边界：服务、连接和密钥

- **一个切换提交点**：持久化本机配置和切换阶段，先准备远端凭据及配对回执；切换时暂停旧目标的写入入口，等待可确认的在途请求、持久化其余待发和插件进度、检查旧库快照，然后原子发布带版本的活动绑定。启动时由该绑定恢复，未到提交点继续本机，已提交则继续远端和导入。请求、出队、界面刷新都带绑定代次，旧请求迟到的回执只结算自己的目标，不能改新目标队列或缓存。录音、采集、插件采集状态和本地权限沿用原设置；交接期间继续收集到加密队列，不双写两个库。配对完成但还未提交时可取消；提交后走切回流程。
- **本机服务**：停止 `top.jinso.tacit.distill`，再停止 `top.jinso.tacit.hub`，等退出并确认旧库可安全关闭；冻结原加密库，检查 WAL/checkpoint 或使用一致性快照机制。发现库仍有外部写入或快照校验失败时，停在本机连接并恢复原任务。保存两个任务的定义、登录启动和整理启用状态，远端模式从登录启动目录撤出这两个定义并 `bootout`，保留采集任务。停掉本机 Bonjour 广播；远端模式禁止把服务器地址发布成这台 Mac 的地址。安装升级与登录启动入口识别活动绑定，升级或重登时不会恢复本机后台，也不初始化或升级封存库。
- **连接文件**：保留原本机 `collector-link.json` 和 `agent-link.json` 的连接定义以及凭据引用，分别准备远端版本。两份文件通过同一活动绑定选择，避免读到一半切换；公开元数据含 `mode`、`hub_id`、`hub_pk`、`device_id` 和地址，文件不含令牌。旧格式继续视为本机；远端凭据缺失、被移除、钥匙串锁住或服务离线时保留待发并提示，禁止用本机 HTTP 或本机管理令牌回退。远端改地址以同一公钥重新验证，身份变更必须重新配对。
- **钥匙串**：现有本机 `db-key`、`device-key`、Mac 与 Agent 私钥、模型密钥留给本机模式。每个远端绑定使用独立 Mac 和 Agent 私钥，按后台及身份命名空间存钥匙串；信箱令牌同样存钥匙串，参考 `relay-device-<device_id>`。音频原件、音频密钥和本机转写模型留在设备；换后台不重置采集权限。本版不跨后台搬运声纹、试听样本和未处理的旧录音状态，远端缺声纹时明确引导「确认我的声音」，保留本机音频及原保留期；远端的试听、补转写或清理命令只处理它有权关联的本机素材。
- **查看窗口**：停旧 `ProjectionSync` 和事件订阅，清除 `viewer-cache.db`、内存原文/页面状态与小组件快照，再按新身份拉取。暂无数据时显示「正在同步时间线…」，信箱可用时走 6.9 的下推；离线可读已同步的授权文字和本机待发记录。私密原文仍只允许管理设备直连且仅留内存，经信箱禁止读取私密。
- **Claude Code / Codex**：沿用现有 MCP 配置。由当前已验证的管理 Mac 调用 `agent.enroll { agent_pk }`，按父 Mac 和公钥幂等创建一个 `local_only=0, role=agent` 身份，禁止通过普通邀请取得或获得管理权限；父设备移除或降权时撤销此身份并审计。允许管理 Mac 经已绑定的信箱做登记，Agent 自己仍只直连。
- **远端模型和状态**：设置读写调用远端 `settings.models.*`、`settings.keys.*` 和 `status.get`。只显示 Anthropic、OpenAI 兼容 API，模型地址按服务器能否访问判断，`localhost` 指服务器。API Key 经加密操作写入服务器的 `sealed-file`；保留本机原配置和密钥，不复制 CLI 凭据。显示服务端时区告警，本机网页和端口编辑只在同机模式提供。
- **身份被撤销后重新配对**：远端绑定因设备被移除或凭据失效而冻结时，「后台服务」提供「重新配对」，只接受同一 `hub_id` 签发的 5 分钟管理邀请（换到别的后台须先切回）。新配对生成新的 Mac 私钥和设备 ID，替换 `remote-<hub_id>/` 下的连接文件与钥匙串条目，并重新 `agent.enroll`；绑定 generation 加 1、仍为 remote+committed。旧代次队列中的记录（含已提交、结果未知的）全部转入新代次重发，中枢按记录 ID 去重；旧身份的信箱 journal 无法再收回执，计为“结局未知”后清掉。历史导入以新身份开新会话，已导入的批次重放记为已存在。本机备份不受影响。

#### 6.12.3 已有记录的导入、备份和切回

1. **范围**：导入旧库中这台 Mac 及其本机 AI 工具的非私密原始记录、补写和关联修正。保留原 ID、`source_ref`、`t_start` 和原始 `device`（包括历史 `device="mac"`），新记录使用远端分配的 `mac-…`。其它设备的历史、录音文件、声纹、旧整理产物、项目手工确认、设备/API 凭据和私密记录链留在备份；需要整套搬迁时按 `docs/zh/server-deployment.md` 处理。导入不带媒体文件或本机路径型附件，对不存在、私密或已删除目标的修正不单独导入。
2. **接口**：在本机运行时对冻结库只读分页导出（不导出明文文件或数据库密钥），远端提供管理 Mac 专用的 `history.import.begin/batch/status/finish` 设备 op。导入会话绑定发起 Mac、目的 `hub_id`、来源快照标识和允许导入的来源/历史身份；服务端复验范围、私密、源身份及修正依据，禁止借导入冒充目标后台已配对的设备。回执和审计仅记 ID、计数及错误类别。
3. **去重和续传**：固定截止快照，用稳定键分页，先原记录后修正。每批最多 200 条，经信箱另受 6.12.4 限制。收据以导入会话 + 批编号 + 内容指纹持久化，与写入同事务；相同批重放返回同一回执，批编号重用但内容变化返回 409。逐项区分新增、同记录已存在、已删除、冲突和拒收，绝不复活、覆盖或静默合并不同内容。
4. **整理**：新采集优先发，历史从冻结库分页读取，不挤占实时待发送队列。导入已确认的日期由远端按远端时区登记待整理范围，遵守每日模型用量上限。
5. **本机备份**：已关闭的原加密库作为备份默认保留到用户手动删除；导入仍在进行、还有待决回执或正在切回时禁止删除。备份隔离于查看、AI 查询和常规自动整理。远端针对导入记录的真删或转私密保留可对照变更水位及导入 ID 映射，在线收到后同步到本机备份（真删走本机真删，转私密追加私密修正）。
6. **切回**：「切回这台 Mac」先暂停远端新发送、导入和写操作，结清在途回执，并在线核对远端的真删、转私密和退出整理；若远端不可达或核对不完整，保留当前绑定，核对后再打开旧库。核对成功后启动本机后台并原子切回查看、采集和 AI 工具，清除远端缓存。已被远端确认的记录和整理结果留在远端，仍在队列中且确认从未提交的本机新记录转给本机。保留远端登记以便一键重新连接；若远端已移除这台 Mac、密钥失效或已非管理设备，则用同一后台的新管理邀请重新配对。

**退出整理**随上述范围内的原记录迁移。冻结导出的每条记录带布尔字段 `distill_excluded`，只有有权导出的根记录可为 `true`。修正随根记录退出，字段为 `false`。字段只用于导入传输和批指纹。目的中枢用已接受的 ID 映射（包括内容完全相同的去重记录）合并退出状态，写原文、退出标记、撤下已有整理及保存批回执在同一事务。等待整理的日期只从仍可整理的记录计算。已退出的原文及其版本沿用原有查阅权限。

支持该字段的 `begin/status/finish` 回传 `distill_exclusions: true`。新写批缺字段或旧客户端未确认支持便尝试结束导入时，返回 `409 history_exclusions_required`。原有批回执可重读。升级后的桌面重新对照旧导入的冻结库，已知的旧会话仍用于查询撤回。桌面只向确认支持的中枢导入；字段也会被旧中枢的原始记录校验拒绝，以保护晚到的批次。

切回用 `history.import.changes/verify` 携带 `distill_exclusions: true` 并校验回传。`excluded` 与真删、转私密共用持久水位，只返回本导入会话已映射的来源根 ID。旧客户端遇到含退出记录的会话须升级后切回。桌面逐页在冻结库内应用，成功后才推进游标。各会话读到同一 `withdrawal_head` 的空尾页后才能打开本机中枢。已打开的本机和远端中枢各自处理其后的新操作。

#### 6.12.4 远端 Mac 经信箱上传

- **入口**：直连与信箱选路放在 Tacit.app 共用设备会话。直连成功后调用 `relay` 刷新配置，网络恢复优先探测直连；仅远端绑定且所有直连候选均不可用时，后台同步请求才投信箱。6.10.5 的 AI 工具保持直连。
- **发送与回执**：每批进入上传前持久化目标后台/设备、空间与信箱、nonce、操作、记录 ID 顺序、创建时间及原封包。PUT 成功状态为「已投递」，并不确认入库；下行验证 HPKE 和 nonce、以 `DeliveryReceipt` 核对完整批次后再确认本机队列并删信。24 小时无确认或收到可重试 5xx 时，对可安全重试的操作使用新 nonce 重发。
- **唯一的下行消费者**：共享信箱泵先识别当前和退役信箱的请求回执，再分流 `projection.*` 和 `relay.moved`；配对临时信箱只处理配对回执。轮询沿用 6.9 前台 30 秒、后台 5 分钟，遇 429/507 按 6.8 退避。
- **分批与容量**：本机实时采集待发上限 1 GiB 独立于信箱 100 MiB 空间限额。直连每批最多 200 条、明文 4 MiB；经信箱每批明文不超过 640 KiB 且封包小于 `hello` 返回的 `message_bytes`。单条过大时保留原 ID 隔离等待直连，不阻塞后续队列。
- **Windows**（2026-12-18）：上传批次的投递凭据和回执以 DPAPI 加密保存。信箱里最多放 8 批，24 小时内等待原回执，期间重启或恢复直连都不重复投。加密待发记录收到完整回执后才删。后台拒收后隔 30 秒再投，每次加倍，最长 1 小时。后台类请求（`sync`、`records.get`、`audio.*`、`projection.*`、`operations.*` 等）内容相同的只投一次，后来的等同一份答复，晚到的答复留 5 分钟；`sync`、`audio.sync`、`collector.status`、`operations.publish`、`operations.capabilities` 各自同时只放一个，总共最多 16 个没答复的。

#### 6.12.5 端口变更行为边界

`port`（本机 HTTP 与本机设备快路）和 `lan_port`（手机与远端设备）为独立端口：

- **修改本机 `port`**：Mac 设置「保存并重启」写入 `hub.json.port` 后重启后台（`RA_PORT` 锁定时不可改）。默认未固定 `--port` / `collector.json.port` 时，Mac 采集端、查看窗口新会话与本机 Claude Code / Codex CLI 会随 `hub.json` 切到新端口；已配对 Android 不受本机 `port` 影响。
- **修改设备 `lan_port` 或外部端口**：同网段同 `hub_id` 下 Mac 刷新 Bonjour 广播，已配对 Android 探测失败后按 `hub_id` 发现新端口并经 `hello` 校验；跨网段或独立服务器手填地址变更时需更新为同身份的新地址或改走中转信箱。

#### 6.12.6 远端桌面离线记录与中枢交接

- 6.8.10 的手机临时副本只进入本机加密查看缓存。搜索和详情按根 ID 合并，正式历史及撤回优先。临时文字不进入 AI、提炼、共享编辑、删除、备份或交接。换代、失权、过期或撤回链不完整时舍弃。正式历史仍按原保留规则处理。

- 远端桌面在发送前加密保留新记录。队列满时保护已经落盘的待发项，新内容进入有界重试，容量耗尽时仍可能丢失新内容。签收按原 ID 核对。离线转写预览仅供本机查看，重连先获取删除指令和当前认声条件，再按原 ID 处理。无可靠声纹或本机模型时继续等待。
- 直连的远端 Mac / Windows 管理设备在 `projection.pull` 附带 `desktop_history: { since, cursor?, limit? }`。中枢先给投影和撤回。仅非重置的最后一页可附 `desktop_history: { through, records, next_cursor }`。按同步序号倒序翻页，首轮 `since=0`，每轮冻结上界。和本页数据一起保存续页游标，最后一页才把 `since` 推到 `through`，补录旧日期也能追上。撤回后只重发仍有权限的当前版本，例如撤销修正后恢复显示的原文。信箱不传该字段中的正文。
- 每条只含根 ID、有效版本 ID、来源、设备、时间、类型、标题和可见正文。排除私密链、旧版本、上下文、文件定位和音频，屏幕、浏览器及过期正文只留骨架。Mac 用查看缓存密钥逐条加密，Windows 用当前用户 DPAPI 保护缓存。只供人离线搜索、查看，结果标为 `offline`，翻页用本机游标。不能把未补齐的空页当作中枢没有记录。权限拒绝和密钥失败不触发网络降级。
- `record_gone` 按根或版本撤回，落盘后才确认投影。离线设备要等下一次连上才知道撤回。重置、移除、失权或换绑定时清理旧查看副本。共享改删校验见 6.9，冲突不自动用最新版本覆盖。
- 同一代投影已处理过的撤回通知晚到时，保留中枢随后下发的有效修订。通知混有新撤回且无法逐条判定时，先移除所涉正文。对照投影后，只有需要复核的修订才回退历史读取进度，直连中枢重新取证。投影游标不回退，待发副本也不会重新显示。两端共用 `schema/fixtures/desktop-history-replay.json` 验证。
- 更换中枢用 `hub-move`，操作步骤见 [部署指南](zh/server-deployment.md#6-从旧-mac-后台迁移到服务器)。旧端冻结并校验备份，新端在空目录验证并出具唯一接收凭据。旧端先封存再签发该接收端的激活凭据。放行前可取消，之后只能在同一接收目录续办。旧版程序不认识封存标记，两端都要升级并停用旧版自启。迁移不合并两个活动数据库。

### 6.13 单段删除的后台存储

`SegmentDeleteSync` 负责鉴权和设备同步，调用 `SegmentCut` 预览和提交。按库隔离，一库一个后台身份，独立的计划密钥和指纹密钥由适配层提供。新增表通过 `segment-cut-schema.ts` 幂等创建，不回填旧数据，不改 `user_version=19`。冻结库导入不执行迁移。**已有删除账本的库不能交给不认识它的旧程序写入**。

| 表 | 持久内容 |
| --- | --- |
| `cut_ops`、`cut_locks` | 全库唯一操作 ULID、认证发起者和范围、5 分钟期限、请求与计划认证值、终态、幂等提交认证值、全库序号及计数。每个录制者和来源只能有一份有效准备。取消、过期或提交释放锁，保留终态 |
| `cut_origins`、`cut_roots` | 录制者和来源对应的当前代、场起点和已删区间并集。保留根关联原时间轴和从零开始的 LF 行位置，原文仍只存记录表 |
| `cut_targets`、`cut_fragments` | 旧根、版本集合、来源、清单标识、原代次、确认区间。新代次为原代次加一。每段按原时间分配独立 ULID 和不透明来源键，重试不再分配 |
| `cut_delivery`、`cut_history` | 每个目标和角色有独立的连续序号、阶段、错误和确认水位。旧冻结库映射单列，阻断旧整场清理，等待专用核对 |
| `cut_keys`、`cut_refs`、`cut_marks` | 密钥版本、后台身份及验证值，旧来源键的带密钥等值索引，按录制者、来源、绝对微秒区间和版本保存的全文与逐句 HMAC。库里不保存指纹密钥。单段路径的旧编号墓碑将来源键置空，内容摘要改用独立用途 HMAC |

`preview` 和 `commit` 按同一全量段快照核对。预览只保存认证值、期限和锁，提交在最外层立即写事务内重算并核对录制端证明、额度、依赖和代次，再替换原文、撤下派生结果、登记通知和收据。状态为 `preview`、`committed`、`cancelled` 或 `expired`。已提交只代表后台事务完成。操作的发起者每次都要重新通过授权，包括查询和同号重试。已有数据缺少可靠定位、整条修正无法还原成可核实的逐行修改或声纹贡献不完整时阻止替换。

- 内部错误为 400 `invalid_request` / `invalid_selection`，403 `forbidden`，404 `not_found`，409 `changed` / `expired` / `busy` / `not_prepared` / `stale_generation` / `unmapped_correction` / `whole_preview_required` / `needs_review` / `replacement_failed` / `outer_transaction`，429 `quota`。身份认证、失败审计、设备协议和展示由接入层处理。
- 上传与补转沿用逐项结果。旧 ID 或已删来源键计重复，`reject_replay` 和 `needs_review` 记为逐项拒收（409），不计入已验证重复。两者均不保存来件，后者须由来源端保留待核对。指纹使用 [设计第 4 节](segment-delete-design.md#4-同时换掉两个编号的重放) 的规范化、强弱阈值和长期保留规则。第一笔提交才请求创建指纹密钥，轮换后仍须能核验所有旧版本。
- 有标记的库缺少校验能力或迁入没有可信身份时，音频不入库。文件导入沿用拒收总数，历史迁入逐项返回固定类别。已关联旧根的冻结库会话返回 409 `needs_review`，不能通过旧协议确认切回。恢复核对与专用投递见 6.14–6.15。

### 6.14 单段删除的设备操作

隔离测试可在构造设备服务时显式传入 `segmentDeleteTestOnly`，提供可信场清单、独立计划密钥和指纹密钥提供者。设备操作采用设备信封的直连和信箱身份，AI 身份一律禁止。本机管理令牌可 POST `/v1/audio/cut/{preview,commit,status,cancel}`。所有请求正文均带数字 `v:1`。操作号与根编号用 ULID，区间为相对场起点的整数微秒，左闭右开。

| 操作 | 其余请求字段 | 结果和约束 |
| --- | --- | --- |
| `audio.cut.preview` | `request={op,scope,date,segment,start,members,first,last,selection?}`，首尾各为 `{root,revision,line}`，行从零起，选区为二元数组 | 返回 `op,state,expires,planMac,cut,deleted_count,copies,targets,ready,devices`。过期时刻为 Unix 毫秒。共享范围 `shared` 限本机或非 Android 管理员。Android `own` 限有独立归属证明的自有完整场。私密场只允许本机或直连管理端预览和提交 |
| `audio.cut.commit` | 原 `request`、`planMac` 和确认的 `cut` | 等所有目标已准备或原声已核实过期。返回 `op,state,seq,deleted_count,expires,fragments,delivery,devices`。全库操作序号与各目标序号独立。丢回复用相同身份、原请求和新信封重试。远程沿用全库真删配额 |
| `audio.cut.status`、`audio.cut.cancel` | `op` | 发起者重新鉴权后返回收据字段和 `ready`。只有 preview 可转 cancelled。取消不会撤销已提交的替换 |
| `audio.cut.pull` | `capability="audio_cut_v1",role,after,pending?,target?` | 返回 `head,more,entry`，一页最多一项，按目标和角色连续处理。录制端可用 pending 查询本机持久锁的 `decision={op,state,prepare}`。仅已证实连续性的 Android 录制端可指定旧身份领取其清理。查看端仅取 reset，备份角色限管理端，私密录制任务禁止走信箱 |
| `audio.cut.progress` | 同样的 capability、role、可选 target 和 `op,phase` | `prepared` 须带 `ticket` 及本端完整 `proofs=[{root,generation,manifest,proof}]`。提交后带该页的 `seq,receipt`，按 pending → blocked → switched → cleaned 推进。重复确认返回当前阶段。报告故障须保持当前未完成阶段，`error_code` 只接受 storage、key_unavailable、needs_review、busy |

预览、提交和状态（含取消收据）里的 `devices` 是 `{"<设备 id>":"<显示名>"}`。只查本次响应中 `targets[].owner`、`copies[].target`、`delivery[].target` 涉及的设备，只返回设备表里有非空显示名的项，没有则返回空对象。名称不参与计划签名和进度匹配，进度仍按设备编号和角色对应。两端缺名时显示“另一台设备”。

Windows 自带后台时，本机管理令牌可 POST `/v1/audio/cut/{pull,progress}`，只接受 `role="recorder"`，目标固定为后台启动时从本机安装配置读取的录制者编号。使用远端后台的 Windows 录制者和查看者走设备信封，由后台从信封确定设备身份。Windows 录制端在替换前落盘封锁，确认 `cleaned` 后才开放保留片段。查看端撤下加密投影缓存及窗口内容后再报 `switched`。

`cut_prepare` 留存分配给录制端的无正文任务和准备证明，`cut_private` 记不可走信箱的操作号。设备 pull 领取准备任务，无单独的 prepare 操作。投递凭据绑定后台、目标、角色、序号和不可变映射。普通同步确认不能推进专用序号。除 6.13 的错误，失效身份返回 401，能力缺失、非法游标、跨页、跳阶段分别返回 409 `upgrade_required`、`invalid_cursor`、`gap`、`invalid_phase`。适配器 409 带 `repreview:true`，录制端仍须先查原操作决定，不能据冲突自行解锁。

`restoreSegmentSnapshot` 仅供隔离恢复测试。在同身份、可信在线账本、独立最新水位与校验密钥齐备时，于临时目录重建整库、增量或可写冻结库。核对历史映射与水位、替换旧版本并复扫，末次核对后原子发布。水位、身份、密钥或版本不符则不发布。整库、增量恢复和可写冻结库切回的水位要求见 6.15。外部已复制的包不在可撤回范围内。

### 6.15 单段删除的录音登记与恢复水位

2026-12-13 用户确认开放，开关已删除。Mac 和 Android 默认启用录音登记与单段删除。本机和远端后台对磁盘数据库启用 `SegmentDeleteSync`，处理 6.14 的操作和 `audio.cut.register`。内存库不自动启用。

只有选区内的原始转写均已登记才显示入口。Mac 读取对话详情的 `records[].segment_cut`，Android 核对本机 `segment_registered` 中当前后台和设备的登记回执。未登记时，Mac 右键菜单不显示删除项，Android 长按仍打开原菜单。

**录音登记 `audio.cut.register`**。录制端在原始转写被后台接收（逐项结果 accepted）之后，为每条原始根发一次，内容不含正文、名字或文件路径：

```json
{"v":1,"capability":"audio_cut_v1","origin":"<ULID>","root":"<ULID>","generation":0,
 "manifest":"<录制端文件清单版本，base64url，≤128 字节>","start":"<场起点 UTC 微秒十进制串>",
 "span":[0,8000000],"lines":[{"line":0,"span":[0,2400000]}],
 "tracks":[{"id":"<不透明轨道编号>","anchors":[[0,0],[8000000,128000]]}]}
```

- `origin` 是录制端在采集时生成、重传不变的录音编号（Mac 用录音目录 ULID，Android 用本机录音场编号）。`root` 必须是该设备上传、尚未被改正替换的原始音频转写记录。身份只取认证上下文，请求里没有 owner 字段。本机 Mac 已有设备链接时，上传和登记使用同一设备身份的信封。没有设备链接时才用本机管理通道 `POST /v1/audio/cut/register`，后台另核对本机采集凭证。
- `span`、`lines[].span` 与锚点时间都是相对 `start` 的整数微秒，左闭右开。`lines` 按零基 LF 行号覆盖原始正文每一个非空行，空行不出现。各行起点按行号不递减，同一音轨内顺序排列且不重叠，麦克风与系统声等不同音轨的行可以重叠。`anchors` 为 `[场内微秒, 有效采样序号]`，两项都严格递增；Mac 每个物理块各自给出，Android 给出连续轨。
- Mac 的 `manifest` 由解密后的录音编号、原始根、状态、起止时间、按登记顺序排列的文件与轨道、块时钟、密文摘要、代次和行定位计算。重听进度和元数据加密随机数不参与。同根换清单仍拒绝。预览准备冲突只在本机记固定类别，不发送提交后的错误回执。
- 保留片段沿用原根起止时间的时区偏移，保留微秒精度。预览只显示到十分之一秒，提交仍用原始整数微秒。
- 后台保留 Windows 片段对应的原块采样锚点，片段按新根编号和当前代次再次定位。保留片段由后台登记，录制端不重复注册。后台把本机录音的采集凭证随保留片段一起安装，以便本机再次转写。备份恢复随删除账本同步已登记的锚点，并对 Windows 音频执行相同的重放检查。
- Mac 原始录音的 `t_end` 保持整秒。登记的 `span[1]` 取它和所有块最晚结束时刻（向上取整到微秒）中较晚者，再减去 `start`。登记和生成删除计划时，后台只允许 Mac 第 0 代整秒记录由最后一个块的结束锚点补足尾秒，最多 1,000,000 微秒（向上取整可能恰好到下一秒）。其他记录仍须精确相等。
- Mac 在登记前按原始音轨核对行区间。`lines` 不带轨道编号，后台逐时段核对同时发言的行数不超过覆盖该时段的轨道数。句间静音可以没有块。每行只用与它相交的块，在交集内换算采样，跨相接块时按 6.13 扩到整行、逐块取帧。行内任何一段缺少覆盖都返回 `needs_review`，不跨空隙外推。
- 后台核对：设备拥有该根；行号、行数与原始正文一致；所有区间落在 `span` 内；同一 `(owner, origin, root)` 重复登记且内容相同返回 200，内容不同返回 409 `changed`；根已被单段删除替换或整条删除返回 409 `stale_generation` / 404。成功写入 `cut_origins` / `cut_roots`（及轨道锚点），返回 `{"registered":true}`。
- 后台据登记生成 6.14 所需的可信场：同一段里同一录制者、同一 `origin` 的根进入 `linked`；其他设备在时间上重叠的音频根没有可核实的同场锚点，一律列为“待核对”副本，**不进入删除集合**，预览的 `copies` 里按设备列为 `{target:"<设备 id>",role:"unverified"}`，不为此分配准备或清理任务。没有登记的根（旧录音、登记失败）不能被单段删除，预览返回 `needs_review`。
- 计划密钥和指纹密钥由后台现有的密钥设施（钥匙串或 sealed-file）保存，首次预览或提交时才创建，不写进数据库和日志。

**恢复时的删除水位**。正式的整库、增量恢复和可写冻结库切回，在库里或恢复包里出现任何单段删除记录（`cut_ops` 有已提交项）时，必须先取得独立的最新删除水位，按 6.14 的 `restoreSegmentSnapshot` 规则核对后才发布：

1. 本机当前在用、同一后台身份的库：直接用它的删除账本。
2. 否则用备份目标目录里的水位镜像 `tacit-cut-ledger.json`：每次单段删除提交后、每次自动备份完成后由后台写入，只含后台身份、全库序号、已提交操作号、密钥版本和用备份密钥派生的认证值；写入失败记入待镜像序号并在下次备份重试。镜像落后于恢复包里的序号时视为无效。
3. 两者都没有：恢复包里**没有**任何单段删除记录时照常恢复，并在恢复结果里注明“无法确认备份之后是否删除过对话片段”；恢复包里**有**单段删除记录时保持隔离，不发布。

外置只读包、已复制或已分享的副本仍不在可撤回范围内。

### 6.16 Apple Watch 直连个人电脑

手表默认可向配对的 iPhone 交付加密录音。选择直连后，个人电脑成为**新录音**的本地处理端。两条路径互斥。每次开始录音绑定一次接收方，物理文件切段不重新选择接收方。原电脑换地址时验证原有身份。断开、重新配对或重装不能授权把库存发给另一个身份。

#### 配对和权限

1. 本机管理界面对 `/v1/settings/devices/watch` 发 POST，开启 10 分钟的邀请。GET 查询当前步骤，POST 到其下的 `approve`、`cancel` 确认或取消本次邀请。电脑仅展示本机私有 IPv4 候选，默认设备端口可省略。手表不跟随 HTTP 重定向。
2. `GET /v1/device/hello` 的 `watch` 在邀请有效时提供会话标识与电脑公钥。发现地址不授予访问权。之后沿用 v1 设备加密信封，`watch.begin` 先提交新设备公钥和随机数承诺，电脑返回随机挑战，`watch.prove` 在信封内提交原随机数和挑战。未完成证明的占位 30 秒后释放。
3. 双方独立算出 8 位核对码，按两组四位展示。输入按顺序为 `tacit-watch-v1`、会话标识、电脑公钥、手表公钥、挑战和原随机数，以斜线分隔，二进制字段为无填充 base64url。取 SHA-256 前四字节大端无符号数对一亿的余数，左侧补零。代码仅用于当面比对。手表可用 `watch.cancel` 取消未完成的比对。在电脑对当前会话和数字确认、手表也提交 `watch.finish` 后，才持久登记 `watch-` 身份。重复确认返回同一设备。
4. 已配对设备只有 `watch.policy` 与 `watch.sync`，没有通用写入、查询、管理或角色升级权限。仅本机管理端可改名、移除。独立服务器、远端管理和信箱都不接受此路径。重连仍需原电脑身份。电脑明确拒绝时停止自动发送，直到用户重新检查连接。

#### 文件、准入和回执

- `watch.policy` 返回 `retention_days`、`purge_before` 与 `available`。录音在手表加密保存，16 kHz 单声道 PCM16，每份最多 28,800,000 个采样。保留期 0 表示关闭自动清理。
- 仅新建且已绑定电脑的表上文件采用分包无损存储。轻声、停顿与最后不足一秒的样本都保留。每包独立判断是否压缩，再连同编码标记一起加密。重启时按已验证的实际字节数恢复，长度校验不符或整包损坏时保留原件。旧文件不重写，发往 iPhone 的文件格式不变。传输仍按采样偏移续传，不传表上文件偏移。
- 手表在前台、录音与回听都空闲时，先发 `watch.sync` 元数据。字段为文件 UUID `id`、同次连续录音的首份 UUID `scene`（省略时用 `id`）、起始毫秒 `start_ms`、采样数 `frames` 和本文件确认标记 `manual`。手动许可只覆盖选中的文件，不沿用到同场其他文件。已有声纹且文件够长时，电脑**先接收声音，再判断是否满足自动转写条件**。
- `send` 的 `next` 是下一段的采样偏移。后续请求重带元数据和 `offset`，每段最多 256,000 个采样，只有尾段可短。载荷二选一，`pcm` 为小端原样字节，`packed` 为四字节小端原字节数及按低高字节分离的差分值经 raw DEFLATE 压缩的结果。两者均为无填充 base64url。重复请求按已接收偏移继续。电脑在内存中最多暂存两份，同一表至多一份，每次只运行一个转写进程。重启后未处理完的文件可从头发送。
- 没有有效的本人声纹或文件短于 20 秒，自动请求直接返回 `needs_consent`。其余自动请求只计算能独立匹配本人的语音，每个候选说话人至少 6 秒，累计本人发言达到 20 秒才转写这一份。已手动同意的文件无需认出本人。手表不接收声纹向量，电脑只用本地语音模型。认声后补转的间隙不增加本人时长。低置信度的静音判定不删除表上录音。
- `busy` 表示等待，`processing` 表示已提交电脑处理，`retry` 表示暂时失败。只有文字与回执一并提交才返回 `ready`。入库前重新检查设备、本人声纹、保留期和删除决定。断连、过期、空结果和待确认均不能当作已保存。丢失回执时用原文件标识查询，`empty` 表示未识别到文字，`expired` 可在延长保留期后重试，`removed` 不得重新发布。
- `watch_receipts` 只存不可直接还原文件名的标识摘要、元数据摘要、状态和必要的首条记录引用。处理中的首尾时间参加最近删除预览与确认，结束后清空。已删除的决定必须挡住迟到的结果。手表只对原电脑已确认保存文字、且整份已超过期限或清理界限的文件执行到期清理。手表手动删除只删表上原声，无法撤回已发出的文件。电脑删除文字不代表表上原声已删。
- 电脑按句写入 `watch.audio`，携带来源设备和 `context.extra.conversation_scene_id`。连续切段保留同场标识，间隔规则仍生效。手表、手机、电脑间有足够对应原句时合并展示和时段统计，各自记录、修正和引用仍保留。仅时间重叠或摘要相似不能合场。没有本机原声凭据时不显示回听和单段删除。
