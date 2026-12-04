---
description: 时间线、搜索、项目页的界面的已确认产品规则
trigger: glob
globs: "collector/Sources/Collector/Viewer/Timeline*.swift, collector/Sources/Collector/Viewer/Day*.swift, collector/Sources/Collector/Viewer/History*.swift, collector/Sources/Collector/Viewer/Review*.swift, collector/Sources/Collector/Viewer/Project*.swift, collector/Sources/Collector/Viewer/ThreadStory*.swift, collector/Sources/Collector/Viewer/Record*.swift, collector/Sources/Collector/Viewer/Reading*.swift, collector/Sources/Collector/Viewer/Distill*.swift, collector/Sources/Collector/Viewer/RootView.swift, collector/Sources/Collector/Viewer/PendingPage.swift, collector/Sources/Collector/Viewer/Strata*.swift, collector/Sources/CollectorCore/Timeline*.swift, collector/Sources/CollectorCore/SourcePresentation.swift, windows/src/Timeline*.tsx, windows/src/Day*.tsx, windows/src/DetailedDay*.tsx, windows/src/Project*.tsx, windows/src/TaskPage.tsx, windows/src/Record*.tsx, windows/src/Activity*.tsx, windows/src/SearchPage.tsx, windows/src/Sidebar.tsx, windows/src/Story*.tsx, windows/src/SourceIcons.tsx, windows/src/ConversationDetail.tsx, android/app/src/main/java/top/jinso/tacit/ui/Timeline*.kt, android/app/src/main/java/top/jinso/tacit/ui/components/SourceIcon.kt"
paths:
  - "collector/Sources/Collector/Viewer/Timeline*.swift"
  - "collector/Sources/Collector/Viewer/Day*.swift"
  - "collector/Sources/Collector/Viewer/History*.swift"
  - "collector/Sources/Collector/Viewer/Review*.swift"
  - "collector/Sources/Collector/Viewer/Project*.swift"
  - "collector/Sources/Collector/Viewer/ThreadStory*.swift"
  - "collector/Sources/Collector/Viewer/Record*.swift"
  - "collector/Sources/Collector/Viewer/Reading*.swift"
  - "collector/Sources/Collector/Viewer/Distill*.swift"
  - "collector/Sources/Collector/Viewer/RootView.swift"
  - "collector/Sources/Collector/Viewer/PendingPage.swift"
  - "collector/Sources/Collector/Viewer/Strata*.swift"
  - "collector/Sources/CollectorCore/Timeline*.swift"
  - "collector/Sources/CollectorCore/SourcePresentation.swift"
  - "windows/src/Timeline*.tsx"
  - "windows/src/Day*.tsx"
  - "windows/src/DetailedDay*.tsx"
  - "windows/src/Project*.tsx"
  - "windows/src/TaskPage.tsx"
  - "windows/src/Record*.tsx"
  - "windows/src/Activity*.tsx"
  - "windows/src/SearchPage.tsx"
  - "windows/src/Sidebar.tsx"
  - "windows/src/Story*.tsx"
  - "windows/src/SourceIcons.tsx"
  - "windows/src/ConversationDetail.tsx"
  - "android/app/src/main/java/top/jinso/tacit/ui/Timeline*.kt"
  - "android/app/src/main/java/top/jinso/tacit/ui/components/SourceIcon.kt"
---

# 时间线、搜索与项目页的界面

- 详情页先说这段在做什么，原始文字折叠。不为此额外调用模型。（2026-11-09 确认）
- 侧栏为时间线、搜索、项目列表。历史记录并入时间线；待确认不单独成页，有问题时在时间线顶部出现一行。事项摘要只给 Agent，界面上只在项目页的“正在推进的事”里出现。（2026-11-17 决定）
- 侧栏可整体收起（⌃⌘S），项目分组可折叠。项目可从右键或项目页右上角“…”菜单“移除项目”：原始记录不删，线程与事实解绑，这个目录以后不再自动识别为项目、AI 查项目进展时也查不到它；不提供恢复入口。待确认里的“忽略”同一语义。（2026-11-18 Claude 决定）侧栏项目列表里一周没有活动的项目收进最下面折叠的“更早”，点开才显示，有新活动自动回到上面（2026-11-23 用户确认，起因是旧项目一直占着位置、移除入口只有右键不好找）。
- 项目页给用户读“这个项目现在怎么样了”，从上到下：项目一句话概况（取已有项目简略版）；正在推进的事，就是 AI 查项目进展时看到的那几件，每件写标题、一句话和最多 2 条还没定的事，点开原地读这件事跨天的经过，从这里进入 AI 记住的要点做纠错，组尾一行淡字说明 AI 工具查项目进展时会看到这几件；最近的进展按天列出这个项目的段，样式同时间线简约档，可加载更早。同一件事不在页面上以两种标题重复出现，不额外调用模型。时间线展开一段时，属于某个事项的段可打开“这件事的经过”，有没有项目都能用。侧栏项目列表不变。（2026-11-19 Claude 决定，同日按用户“项目页看着很懵”的反馈替代上午的版本）
- 时间线优先让人连续读完当天活动，同时能沿左侧时间查找。侧栏选中态用中性暖灰。（2026-11-18 用户确认对照稿）
- 时间线分简约和详细两档，日期行右侧切换并记住选择，默认简约。简约是阅读列表：左列开始时刻，圆点挂在连续细轴上，右侧标题、描述、一排小号来源图标；时间列、细轴和正文作为一个整体居中，日期与概述对齐时间列左缘。详细就是原“这一天的全部记录”：统计、按来源分泳道的时间轴、按小时分隔的活动行和右侧详情，不再单独成页。（2026-11-18 Claude 决定，同日按用户反馈把详细档改回老版本形式）
- Mac 时间线页头只留一行（2026-12-04 Claude 决定）：日期、“…”菜单、多台设备时的筛选图标、前后一天、简约与详细，换天时按钮不移位。“删除最近记录…”在“…”菜单里，只在今天出现；可补转的录音在简约档放页脚，详细档没有页脚、留在页首。Windows 下次改时间线时跟上。
- 展开一段时，AI 会话、聊天、录音、手写等主体记录在前；屏幕、浏览器、应用使用这类骨架记录折叠成一行，点开再列。记录详情页与时间线同宽，屏幕识字的碎行在展示时合并成可读的行，存储的原文和复制内容不变。（2026-11-18 Claude 决定）
- 时间线只展示能说明具体行动、结果或明确决定的内容。只有采集存在、重复催促或空泛任务安排的内容不占一条正文；模型省略的段不自动补成占位文字，原文仍可搜索和从全天记录查看。（2026-11-17 确认）
- 首页保留连续活动的真实先后，不把中断前后的时间拼成一段。跨天经过只按已有归属串联，不凭标题相似合并，不额外调用模型生成一份项目报告。（2026-11-17 确认，项目页结构见上，2026-11-19 调整）
- 来源图标代表文字实际引用的来源，同一时段的背景应用不作为内容来源展示。简约档的时间轴只表达可读活动，来源泳道在详细档。（2026-11-17 确认，2026-11-18 调整）
- 来源图标两端一致（2026-11-24 用户要求“直接用原生的”）：有对应应用就用这台设备上装的应用图标（Mac 读 Mac 上的，手机读手机上的 Claude、ChatGPT、微信；Codex 没有独立应用时借用 ChatGPT），没有才用同一套 Phosphor 符号，手机录音是手机外形、Mac 录音是麦克风。列表不另加设备标签；出现第二台同类设备时再在展开的原文里标设备名。还没整理的段（时间线草稿、手机上还没写总结的对话）在手机上和 Mac 一样用空心点，不加文字标签。（2026-11-24 Claude 决定，用户同意）
- 日期承担一天的视觉锚点，当天概述接在日期后；列表用连续细轴和自然的起止时间串起活动，避免逐条表格分隔。沿用暖灰、铜绿与有限字号；按来源着色的泳道只在详细档出现。（2026-11-17 用户参考旧版后授权完善，2026-11-18 调整）
- 时间线和搜索按当天全部段的项目数决定是否标项目名：多项目才标，无项目的段和项目页不标。来源用可辨认的应用图标，取不到才用符号，和展开控件分开。段原地展开，不用暗示跳转的箭头；页面不重复侧栏已有的标题。（2026-11-17 Claude 决定）
- 在场时长为 0 的段照常显示在列表，左侧只显示开始时刻，时间轴不为它画条。所有数据源关闭时底部状态显示“未在记录”，暂停优先显示暂停状态。（2026-11-17 Claude 决定）
- 两端的简约时间线、搜索和项目页共用居中的阅读栏。简约时间线以日期和当天概述开头，概述下方的活动条按中枢随日时间线返回的在场时段绘制，中间的空档留白。旧日记只有累计时长时，能确认覆盖整段才画。零时长活动照常列出，时间列只显示开始时刻。搜索结果先展示最多两行原话，高亮命中词，会话或来源标题排在下面。只有标题可展示时，以标题为主。（2026-12-02 用户确认）
- Mac 详细时间线按当天的本地钟面时刻定位章节。「暂停到明天」在下一个本地日期开始时恢复，即使遇到夏令时、那天从 01:00 开始。（2026-12-02 用户确认）
- “此刻”显示整理失败或尚有新活动待整理的状态；不把旧摘要当作已跟上最新活动。（2026-11-13 确认）
