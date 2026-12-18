---
paths:
  - "collector/Sources/Collector/Viewer/Conversation*.swift"
  - "collector/Sources/Collector/Viewer/LocalAudioPlayback.swift"
  - "collector/Sources/Collector/Viewer/CitationFocus.swift"
  - "collector/Sources/Collector/Viewer/History*.swift"
  - "collector/Sources/Collector/Viewer/Record*.swift"
  - "collector/Sources/CollectorCore/Conversation*.swift"
  - "android/app/src/main/java/top/jinso/tacit/ui/Conversation*.kt"
  - "android/app/src/main/java/top/jinso/tacit/ui/AudioConversationRows.kt"
  - "android/app/src/main/java/top/jinso/tacit/core/Conversation*.kt"
  - "hub/src/conversation-*.ts"
  - "schema/fixtures/conversation-*.json"
  - "collector/Tests/CollectorTests/Conversation*.swift"
---

# 谈话分享、原文、纠错与回听

- Android 系统回收进程后，重新打开时只凭记录标识从本机现存谈话恢复阅读，不保存正文、搜索词或未提交的编辑。谈话和逐句原文沿用列表的时制，保留录制地时间。（2026-12-18 用户确认，见 ConversationReadingTest、UiFormatTest）

涉及整段改写或删除时，同时查 `docs/rules/reading-ui.md`。

- 详情里的「重新转写」只对这一场生效，需在录音设备上明确确认。只处理保留期内有原声、能对回原句且未手改的内容。结果沿用可读稿，保留转写原文和人工纠正，不改变以后用的档位。没有可靠定位时不推算句子时间。（2026-12-14 用户确认测试后执行）

- Android 录音详情跟 Mac 保持一致，手机按窄屏排版。标题下放来源、时间和时长，长摘要先显示短版，按需展开全文和已有要点。用「对话 / 转写原文」切换，两边文字一样时不显示。说话人、能确认的时间和可用的播放键在正文上方，正文占整行。时间线内的同步对话也用这套排版，只有文字时不显示播放键。见 `schema/fixtures/conversation-summary-preview.json`、`TranscriptVisibilityTest`。（2026-12-15 用户确认方向，Codex 定细节）
- 手机详情页里同一件事只写一次（2026-12-17 Claude 决定，起因是用户报告一段 12 秒的录音点开后，来源、时间和唯一一句话各写了两三遍）：所有详情页都先写标题，下面一行写来源、时间和时长，今年的不写年份，标题是“一场对话”时不再写来源名；一段只有一场录音、一个聊天或一次 AI 会话时，原文上方不另写来源行；草稿那一句摘自原文，原文读到后就不写，读不到时仍显示；被静音切成几条的同一场录音连着读，有单条修改权限时仍分开列；电脑同步来的对话和手机自己录的用同一套可读版，时刻按手机的时区写；“转写原文”末尾的各段录音收成一行“N 段录音”。回归用例 `SegmentOriginalsTest`、`TranscriptVisibilityTest.aShortSyncedRecordingOpensStraightOntoItsWords`。
- Android 回听时只给当前播放的原话加主题色浅底，换句时标记跟过去，停止后撤下。没有可回听的音频时只显示文字。（2026-12-13 用户选定保留版，Codex 落实）
- 两端的回听入口要一眼可见。Mac 突出播放键和可点的时间，Android 合并的段落写「逐句听」，点开后逐句回听。沿用原有的回听范围。（2026-12-15 用户确认方向，Codex 定细节，见 `TranscriptVisibilityTest`）
- 分享谈话先预览，默认只选摘要，没有摘要时只选第一段。用户明确选整场才分享全文。预览不附原声、文件路径和内部编号。（2026-12-12 用户确认）
- Mac 对话详情中，点有依据的总结要点文字，滚到第一句依据所在的段落并用主题色浅底标出对应原话，约 1.5 秒后淡出；整理过的原文里找不到就展开并定位转写原文。展开的转写原文可以跨行选择复制。无可用依据的要点照常显示，有效点击等原文可用且滚动结束后只定位一次，系统开启“减少动态效果”时直接定位并静态标出再移除。（2026-12-06 用户确认）
- 对话默认看可读版（2026-12-10 Claude 决定）：去掉口头禅和重复，同一人接着说的并成一段，同一场的录音碎片连起来读，原来的记录和时间照存；点一次在可读版和原文之间切换，总结的依据跳到对应原句；每段的“查看原句”在 Mac 上悬停才出现，手机只在并了几句的段上出现。可读版只校对能确认的项目名和人名同音错字，不改意思，点改过的词能看原字。
- 场内起名（2026-12-10 Claude 决定）：在带编号的“对方 N”原句或可读段上，Mac 右键、手机长按选“这是谁…”，原位填名字，清空保存即恢复编号。名字在能确认属于同一人的原文视图、可读版、复制分享、总结和搜索中使用，两人同名仍各自分段。权限沿用逐句修正。原始转写、Agent 原文读取和原文导出保留编号。
- 改一句转写（2026-12-10 Claude 决定，细化“改写和删除不用先点开”里的改字）：在原文里改，Mac 悬停这一句出现编辑按钮、右键有“改这句…”，手机长按这一句出“改这句…”和“复制这句”；手机只改本机录的，电脑能改所有看得到的。保存后这句标“已修正”，能打开原句，时间和说话人不变。
- 改一句的说话人（2026-12-12 用户确认，Claude 定细节）：在原文里，Mac 右键一句有“改说话人”，手机长按一句有“改说话人…”，和“改这句…”并列。候选是这一句所在录音里出现过的说话人加上“我”，起过名的显示名字；改过的句子多一项“恢复原来的说话人”。保存后这句标“已修正”，能看到原来的说话人，时间和文字不变。只改显示和搜索、总结、复制分享、AI 工具里的归属，用过旧归属的总结撤下重写。不当作认声依据：声纹、“我”的认定、聚类和阈值不变，本人在场 20 秒门槛和要不要转写仍只按声音判断。权限同改一句转写。同场另一台设备才有的“对方 N”不在候选里。样例见 `schema/fixtures/conversation-speaker-correction.json`。
- 阅读和分享可读版时保留能改变意思的短答，长段在原句之间断开，只在未手改的单句内收起明确的口吃重复和停顿，短答不借下一句的长度判断。整理时可结合已有常用专名和同场原话校对同音错字，有歧义就保留原字。不新增模型请求，不重跑旧录音，原文与定位不动。样例见 `schema/fixtures/conversation-{readable,reading-repeats,reading-pauses,name-spelling}.json`。（2026-12-13 用户确认，2026-12-14 用户确认离线整理方向）
- Mac 录音详情先显示短摘要，要点需要时展开。按说话人排版，可回听的时间旁常显播放图标，点时间播放或停止，同一时间只播一段。播放标出当前段，原句起点可靠时随声音标到句。只有录音的这台 Mac 上、保留期内原声还在时才提供回听。手机或别的设备录的、已过保留期或删除的、含脱敏句或时间无法定位的段只显示文字。播放不改记录、不上传。（2026-12-10 用户确认回听范围，2026-12-13 用户确认详情页和播放改动）
