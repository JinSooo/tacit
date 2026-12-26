---
paths:
  - "collector/Sources/AudioWorker/**"
  - "collector/Sources/AudioStore/**"
  - "collector/Sources/Collector/{Audio*,Microphone*,LiveAudioLevel}.swift"
  - "collector/Sources/CollectorCore/{Audio*,Meeting*,Microphone*,Recording*}.swift"
  - "collector/Sources/Collector/Viewer/{SettingsTranscription,Recording*,Audio*,Meeting*}.swift"
  - "collector/Tests/**/{Music*,Audio*,Meeting*,Microphone*}.swift"
  - "schema/fixtures/audio-music-policy.json"
---

# Mac 录音、会议、音乐和麦克风

- Mac 更新、重开、唤醒沿用开关与暂停截止时间，休眠前收尾，锁屏照常。两路独立恢复，启动崩溃只自动重试一次，再崩溃只隔离该路，手动关开录音可重试。切换后台前两路尾音留在原后台。（2026-12-16 用户确认方向，Codex 定细节）
- Mac 会议例外限已识别的时段和对应进程。多用途应用须同时收发声音，已确认的通话静音后可跟随原进程持续播放。浏览器、单独播放和多个候选不触发。新录的会议与日常分存。旧混合录音有明确会议时段时，只对会内部分自动转写、取试听样本，会外系统声仅供本地消回声。旧版无时段、已存文字及手动补转不变。见 AudioCoordinatorTests、MeetingWorkerTests。（2026-12-16 用户确认方向，Codex 定细节，替代 12-07 不限播放进程的规则）
- Mac 会议时段留前后 2 秒，落盘延迟最多回溯 10.24 秒。采样、跨段、旧时间精度及崩溃恢复见 MeetingMicrophoneHistoryTests、AudioCoordinatorTests。（2026-12-06 Claude 决定）
- Mac 用 Android 同版的本地 CED 音乐模型检查非会议时段的麦克风人声片段。每段取中间最多 3 秒、前 10 个类别。Music（137）、Singing（27）、Song（266）、Vocal music（254）、Pop music（216）任一达到 0.4 就判为音乐。会议时段按片段判断，系统声轨沿用原规则。开启录音后在后台补装模型，下载、加载或推理失败时照常录音转写。别的设备播出的电视对白或播报仍可能被当成说话。两端共用 `schema/fixtures/audio-music-policy.json` 验证音乐判定。（2026-12-06 用户确认）判为音乐的片段，只有同时满足两条才照常归簇和转写、留下的发言可作为本人准入证据：模型判断它主要是说话（Speech（0）不低于 0.5，且高于 Singing（27）、Song（266）、Vocal music（254）中最高的一项），并且自己的任一标准声纹窗口与已确认的本人声纹达到正常准入门槛（默认余弦 0.49，后台可覆盖）。跟着唱、哼歌和纯音乐即使声纹像本人也跳过（2026-12-07 Claude 决定，用户同意，起因是回放时这条例外放行的两场是本人跟唱和纯音乐；用模型通用的说话/唱歌类别判定，不按个人录音调门槛）。簇中心和宽松挂簇的标签不能作为例外依据；只有判为音乐的片段才做这次比对。没有本人声纹或各窗口都没达到门槛时整段跳过，不转写、不入库、不进待确认。首次确认本人声纹后重新处理保留期内的对话时要重判（含没有例外字段的旧缓存），缓存里已判为音乐的片段重新取一次说话/唱歌分数。此例外只用于 Mac，Android 另有本人语音累计 20 秒的准入要求，手机外放时也会暂停采集。（2026-12-06 Claude 决定，起因是真模型实测人在轻背景音乐里说话也被判为音乐）

- Mac 录音的麦克风默认固定用自带麦克风，不跟随系统默认输入（避免把蓝牙耳机切到通话模式、音质变差）；菜单栏和设置页都可以切换到“跟随系统默认”或指定设备，选中的设备断开时回落到自带麦克风。（2026-11-09 确认）

跨端转写准入和通用会议软件名单见 `docs/rules/audio.md`。
