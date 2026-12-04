---
description: 录音、转写、单场对话总结的已确认产品规则
trigger: glob
globs: "collector/Sources/AudioWorker/**, collector/Sources/AudioStore/**, collector/Sources/Collector/Audio*.swift, collector/Sources/Collector/Microphone*.swift, collector/Sources/CollectorCore/Audio*.swift, collector/Sources/CollectorCore/Meeting*.swift, collector/Sources/CollectorCore/MicrophoneSelection.swift, collector/Sources/CollectorCore/WhisperLibrary.swift, hub/src/audio*.ts, hub/src/conversations.ts, android/app/src/main/java/top/jinso/tacit/audio/**, android/app/src/main/java/top/jinso/tacit/summary/**, windows/src-tauri/src/audio/**, windows/src-tauri/src/transcribe/**, windows/src-tauri/src/recording_pause.rs, native/whisper/**, scripts/build-whisper.ts, scripts/fetch-audio-lib.sh"
paths:
  - "collector/Sources/AudioWorker/**"
  - "collector/Sources/AudioStore/**"
  - "collector/Sources/Collector/Audio*.swift"
  - "collector/Sources/Collector/Microphone*.swift"
  - "collector/Sources/CollectorCore/Audio*.swift"
  - "collector/Sources/CollectorCore/Meeting*.swift"
  - "collector/Sources/CollectorCore/MicrophoneSelection.swift"
  - "collector/Sources/CollectorCore/WhisperLibrary.swift"
  - "hub/src/audio*.ts"
  - "hub/src/conversations.ts"
  - "android/app/src/main/java/top/jinso/tacit/audio/**"
  - "android/app/src/main/java/top/jinso/tacit/summary/**"
  - "windows/src-tauri/src/audio/**"
  - "windows/src-tauri/src/transcribe/**"
  - "windows/src-tauri/src/recording_pause.rs"
  - "native/whisper/**"
  - "scripts/build-whisper.ts"
  - "scripts/fetch-audio-lib.sh"
---

# 录音、转写与单场总结

- Mac 和 Windows 可由用户找回自动跳过或重试已用尽、仍有本机原声的录音。先试听、选择并确认，只把所选片段的转写送往当前后台，一场保存一条原文。会议以外的系统声仍只用于消回声。Android 对话逐句回听只在录音手机上使用原保留期内的原声，脱敏或无法单独定位的句子只展示文字。（2026-12-02 用户确认）
- 日常转写用 SenseVoice int8。桌面手动补转选择 Whisper large-v3-turbo Q5_0，优先兼顾背景人声、带噪英语和中英技术词。等用户确认补转才准备这份模型。（2026-12-03 用户确认）
- 录音默认只分“我”和“对方”，不逐个声音进待确认；已确认的声纹和已有说话人数据保留。（2026-11-16 确认）
- 没确认过的声音（不是“我”、没起名、没忽略），在它出现过的录音全部过了保留期后连声纹一起删除；已转写的文字照旧显示“对方 N”。（2026-11-20 Claude 决定，用户同意）
- 音频：没有用户声音的对话不转写、不离开设备，会议软件正在用麦克风时例外（日历有会的例外随日历来源 2026-11-22 撤下）。“我”的声音只需确认一次，从时间线顶部的确认提示完成，不做注册流程；确认前音频只留在本机保留期内，确认后对保留期内的音频补转写。“我”以外的声音不进待确认。（2026-11-09 确认，2026-11-17 Claude 裁定）不开会（会议软件没在用麦克风）时，系统声音那一路不转写进记录、它的说话人不进待确认，只用来去掉麦克风录到的回声（2026-11-09 确认，解决音乐歌词进 History）。
- 会议软件名单补上钉钉、QQ、Telegram、企业微信、Slack、Discord、Webex；浏览器不算会议软件（2026-11-12 确认）。
- Mac 录音的麦克风默认固定用自带麦克风，不跟随系统默认输入（避免把蓝牙耳机切到通话模式、音质变差）；菜单栏和设置页都可以切换到“跟随系统默认”或指定设备，选中的设备断开时回落到自带麦克风。（2026-11-09 确认）
- 每台设备转写自己录的音频，中枢只接收文字、声纹向量和质量指标，不接收音频；唯一例外是待确认列表要播放的试听样本。原始音频默认只留在录音的设备上。（2026-11-08 确认）转写引擎由用户在设置里选：本地模型（默认）或云端转写服务。云端是否使用由用户决定，系统只提供入口，默认不开；开了以后，这台设备要转写的音频直接发给用户填的云端服务，设置页写明这一点。中枢仍然不接收音频。（2026-11-10 确认）
- 对话（录音）按"场"看：相邻两条对话间隔不超过 10 分钟、且同在一个会议软件里（或都不在会议里）算同一场，全部记录里一场一行，进时间线时按切段规则成段（2026-11-17 Claude 裁定）；开会和会后的聊天不连在一起。详情页先是总结，再是整理过的原文（去掉语气词和识别噪声、同一个人接着说的合成一段、说话人叫“我”和“对方”，同一场有多位对方时按出场顺序叫“对方 1”“对方 2”，已确认过名字的沿用名字），转写原文仍可展开查看。每场对话结束 10 分钟后、整理后不少于 200 字、不是私密的，用实时整理那一档写一段总结（标题、2–4 句、最多 5 条要点），这是详情页"不额外调用模型"（`docs/rules/reading-ui.md`）的例外；删掉其中的记录时总结一起删、按剩下的重写。（2026-11-11 确认）
- 每端先写自己录音的单场总结（2026-11-23 用户确认，起因是“万一只用手机、没有中枢呢”）：整理分两层。单场对话总结（标题、2–4 句、最多 5 条要点）只用到录音那台设备自己的记录，可以由这台设备写，和转写由设备自己做是同一类事；跨来源的整合（时间线切段、当天概述、事项、项目、多设备拼合）只在中枢做，结果只由中枢写。星形同步一条里“整理只在中枢做”指的是第二层。手机设置里的“手机对话总结”默认关闭：填 OpenAI 兼容的服务地址、模型名和 API key（key 存在手机的加密库里，界面只显示“已设置”，可删除）；出错的说法和显示时机与 Mac 的模型错误规则一致（2026-11-25）；可以填本机或家里网络中的模型服务（公网地址必须 https），手机上不内置模型。打开后手机按中枢同一套规则写：同样分场（相邻不超过 10 分钟）、结束 10 分钟后、整理后不少于 200 字、不是私密的、只看最近 7 天、每轮最多 4 场，用同一份提示词。同一场不付两次钱：手机同步时告诉中枢自己写不写，开着时中枢不再给这台手机的对话写总结，只采用手机传上来的（组成和中枢分出的那一场完全一致才采用）；关着时照旧由中枢写、发回手机；中枢已经写好的场，手机不再重写。删掉其中的记录时两边的总结一起删，按剩下的重写。
- 录音用的语音模型（Mac 和 Android 共用）先从我们自己的 GitHub Release `models-v<N>` 下载原样副本，失败再走上游（sherpa-onnx、Hugging Face）。上游会重传文件：2026-11-19 声纹模型被重新导出、校验值变了，之后新装的 Mac 和手机录音都卡在“下载或校验失败”。所以一个文件可以认多个校验值，新认一个版本前先用同一段语音比对结果一致；副本内容要换就发新的 `models-v<N>`，不改已发的（2026-11-26 用户确认）。每个文件另有 ModelScope 上别人传的原样副本（锁在固定提交、照样校验，没了就退回其他来源），下载前先向每个来源取一小段测速，按实际快慢决定先后；来源都在同一站点时不测速，仍先用我们的副本，失败或校验不符再换下一个（2026-11-27 真机验证时补上 VAD 和声纹模型的 ModelScope 副本：手机直连 GitHub 只有约 20 KB/s，40 MB 的声纹模型要下半小时）；不按语言、时区猜用户在国内还是国外（2026-11-27 Claude 决定，用户同意，起因是国内直连 GitHub 约 1 MB/s、Hugging Face 不通，ModelScope 约 17 MB/s，而国外用户情况相反）。
