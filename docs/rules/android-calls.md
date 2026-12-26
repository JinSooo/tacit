---
paths:
  - "android/app/src/main/java/top/jinso/tacit/audio/{Call*,AudioController,AudioRecorderService,PairingNotice,PhoneTrial,VoicePlaybackTap,AudioProcessor,RecordingResume,DailyAudio*,AudioContinuation}.kt"
  - "android/app/src/main/java/top/jinso/tacit/ui/{Call*,AudioSettings,AudioPage,SettingsPage,TacitRoot}.kt"
  - "android/app/src/main/java/top/jinso/tacit/{MainActivity,TacitApp}.kt"
  - "android/app/src/main/AndroidManifest.xml"
  - "android/app/src/main/res/**/strings.xml"
  - "android/app/src/*Test/**/{Call*,AudioPipeline*}.kt"
  - "android/app/src/test/**/Call*.kt"
  - "docs/zh/android-and-sync.md"
---

# Android 网络通话和会议录音

- Android 14 起正式/调试包均支持网络通话和会议，默认关。“录音”下只放开关和一句用途，开启引导含无线调试权限、就绪用法和[文档](../zh/android-and-sync.md#自动录制通话和会议)。已配对跳过配对。所有人同意后开启，覆盖当时已装的支持应用，忽略旧勾选。排除运营商电话和系统录音机，不申请通话记录或录音目录权限。（2026-12-16 用户确认）
- 成功开启后记住选择。更新、进程退出或重启后首次打开，随日常录音恢复，等可信 Wi-Fi 和无线调试重连。主动停用或暂停日常录音后保持关闭。写入失败时旧设置不能单独恢复录音。无法确认已撤销时先停止本次录音，提示重试，不能显示已关闭。仅有配对、旧中断提醒及新装、重装的应用均未获授权。见 `CallChoiceStoreTest`、`CallReminderDeviceTest`、`CallRecoveryTest`、`CallRecoveryUpgradeProbe`。（2026-12-16 用户确认，Codex 定迁移）
- 就绪后只录新通话和会议，逐场加密，沿用保留期。无需逐通确认、续期、出门前操作、持续 Wi-Fi、电脑或 Shizuku。（2026-12-15 用户确认）
- 新录的已确认网络通话和会议即使未确认声纹、只听不说或发言不足 20 秒，也按现有云端转写和同步设置自动转写。日常录音和旧记录不变，不追溯。见 `AudioPipelineDeviceTest`。（2026-12-16 用户确认）
- 通话优先，语音焦点只能提前让麦。自动开始须同一支持应用的语音播放、麦克风和系统通话状态相符。未开麦入会须点通知确认并复核原播放器，避免录等待音。仅同场可续录，来源冲突不录。麦克风不可用或系统把通话应用静音时，Tacit 释放麦克风，本场不反复抢麦。应用内静音仍可能录到身边声音。停用或断开后等通话让麦再恢复日常录音。音量提示不代表双向可用，互听和回听分别验收。见 `CallRouteTest`、`CallTrialAudioTest` 和 `MicrophoneRecoveryTest`。（2026-12-16 Codex 针对用户反馈修复）
- 重连时开关保留选择，标明未就绪。恢复失败、授权失效、长时间离线或等不到日常录音且没有日常提醒时，通知允许时振动一次，首页和常驻通知直达开关。就绪或停用才清提醒，划走不停用。主动暂停、停用和挂断不提醒。见 `CallReminderDeviceTest`、`OfflineTrialDeviceTest`。（2026-12-16 用户确认）

日常录音、转写准入和保留期另见 `docs/rules/audio.md`，设备权限与升级另见 `docs/rules/android.md`。
