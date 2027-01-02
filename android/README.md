English | [简体中文](README.zh-CN.md)

# Tacit for Android

Record, transcribe and search conversations on an Android phone without a computer. Open a day to play a sentence, copy text or delete an entry. Pair with a Mac, a Windows PC or a self-hosted hub to see phone transcripts alongside your other work. Get consent before recording and follow local rules.

## Record your first conversation

Audio is encrypted on your phone. Transcription runs locally by default. To transcribe an everyday conversation automatically, confirm your voice first. Tacit needs to recognize at least 20 seconds of your speech in that conversation. Confirmed calls and meetings can be transcribed even if you only listen. [Transcription rules](../docs/sources-and-recording.md)

On first launch, enable recording and grant microphone access. After the phone restarts or the system stops recording, reopen Tacit to resume. You can turn it off in Settings or from the notification. Listen to a sample and confirm your voice once. Download the speech models (about 280 MB) from the home screen, or in **Settings › Speech transcription**, where you can also import them from a verified local model directory. Transcription uses SenseVoice on the CPU. Supported Snapdragon 8 Gen 3 phones can use optional QNN acceleration with CPU fallback. For systems such as HyperOS, see **Settings › Background operation** for autostart and battery management.

SQLCipher encrypts local records. Android Keystore protects the database and audio keys. Tacit masks recognized secrets before saving text. Cloud transcription sends speech clips to your provider. **Phone conversation summaries** is off by default. Enabling it sends non-private transcripts to your chosen OpenAI-compatible provider.

[Download for Android](https://tacit.jinso.top/en/download/#download-android). You need an arm64 phone running Android 9 or later. For updates, choose **Check for updates** in **Settings › Software update**. To update manually, install the official APK over the existing app with the same signing certificate and package name, `top.jinso.tacit`. Don’t uninstall first. [Updates and compatibility](../docs/changelog.md#how-to-update)

Share pictures, audio and video to Tacit from a gallery, recorder or file manager. Originals and recognized text stay on this phone. The app includes Simplified Chinese, Traditional Chinese and English OCR. Speech uses the local model. [Import and playback](../docs/importing-media.md)

Licenses for bundled components and models, including libFLAC, `sherpa-onnx`, ONNX Runtime, FunASR, Qualcomm QNN, Tesseract4Android, tessdata_fast, Phosphor, and LobeHub Icons, are in `app/src/main/assets/licenses/`. This software is based in part on the work of the Independent JPEG Group.

## Connect to a computer

> [!IMPORTANT]
> Pair only with devices you trust. A new computer also receives eligible older transcripts. By default the phone can read and cache authorized text, and may receive API keys before asking whether to use the computer’s settings. [What pairing shares](../docs/android-and-sync.md#pair-your-phone)

1. On Mac or Windows, select **Phone** under **Settings › Devices › Add device**. If Windows shows **Allow connections**, click it and approve the prompt. Invitations expire after 10 minutes and work once.
2. On the phone, open **Settings › Connect to a computer**. Scan the code, or paste the invitation link and tap **Connect**. This page also covers Tailscale and the direct address for connecting across networks.
3. Check the computer name and last sync time. The phone sends eligible transcripts and summaries. Deletions and corrections sync in both directions. Official Tacit Sync relays end-to-end encrypted messages by default. You can turn it off or run your own relay.

Pairing doesn’t copy the original audio to your computer. The phone keeps its own audio retention setting. If it adopts a voiceprint from the computer at first pairing, that copy stays on your phone. **Disconnect** removes the shared timeline and keeps your local audio, transcripts, voice data and settings.

## Back up to your own drive

**Daily via the main computer.** Choose a synced drive folder on the main computer and allow the phone under **Automatic backup › Other devices**. Connect directly, join under **Settings › Cloud backup** on the phone, save its separate key and confirm. Each successful update replaces the previous file. Delivery waits if the computer is off. [Restore the latest phone file from the drive](../docs/privacy-and-data.md#what-can-i-recover-if-only-one-device-has-backups-on) without the original computer.

**A single copy.** In **Settings › Cloud backup**, choose **Save encrypted backup file**. Copy this file’s recovery key to a password manager, then choose where to save the `.tacit-phone` file. If Google Drive, Baidu Netdisk or Aliyun Drive appears in the Android file picker, you can choose it directly. Otherwise save locally and upload it yourself. Tacit reads back the saved file to verify it. Check upload completion in your drive app.

The file includes phone text and retained audio, including private conversations. It won’t update automatically or reflect later deletions. Remove outdated files from your storage yourself. To restore, choose **Restore from file**, paste that file’s key and select the latest phone backup. A new phone can’t check later deletions on the original phone. Tacit skips existing and locally deleted records. Eligible text can sync to a paired computer. You can save recordings separately as an **unencrypted ZIP of WAV files**.

For automatic backups to **123 Cloud Drive**, enable WebDAV with read/write access, then choose **Back up to your storage › 123 Cloud Drive** and enter the WebDAV credentials. Use an existing subfolder or leave it blank. Keep the automatic backup key separately and use **Restore from cloud** with the same location.

## Local recording format

When using Fast, you can remove an installed Precise model in **Settings › Free up space**. Tacit asks before downloading about 1.88 GB when you next need Precise. It removes a temporary download after a single conversation and keeps the model offline if you select Precise as the default.

New recordings use encrypted, lossless FLAC when it saves space. While charging, Tacit also tries lossless predictive coding on older recordings, including FLAC files. It keeps the smaller version only after verifying every sample on the phone. Android also compresses the encrypted timeline cache and offline search index. On Android 11 and later, it can load verified fast transcription and speaker models directly from a lossless archive. Follow the [recording, model storage and downgrade instructions](../docs/privacy-and-data.md#free-up-space-on-this-device) before returning to an older build.

## Build and verify

You'll need Android SDK 35, NDK 28.2.13676358, CMake 3.22.1, Git, JDK 17, cached Gradle dependencies, and both sherpa-onnx AARs in `app/libs/`. The app packages the QNN-compatible `arm64-v8a` AAR. The CPU AAR is the upstream dependency used to produce it. The first native build fetches pinned qwen-asr and libFLAC sources. CMake verifies the libFLAC archive against its pinned SHA-256. Model weights are downloaded only when requested in the app.

Install Bun and Rust 1.97 or later. Run `rustup target add aarch64-linux-android`. Gradle builds the mobile NSH runtime from `native/nsh-mobile/Cargo.lock` and bundles the shared reader as local bytecode. The first build needs access to the locked Cargo packages and the pinned NSH compiler. For an offline build, warm both caches first. Gradle’s offline flag only controls Gradle dependency resolution. To check just the reader, run `bun scripts/mobile-ui.ts check` from the repository root.

```sh
export JAVA_HOME=/opt/homebrew/opt/openjdk@17
export ANDROID_HOME="$HOME/Library/Android/sdk"
./scripts/verify.sh
```

Offline verification needs both AARs and cached qwen-asr and libFLAC sources for the selected build variant. For missing AARs, `scripts/prepare-speech.sh` prepares and verifies the pinned upstream artifacts. That step needs a network connection or a populated artifact cache. The app prepares the speech models separately.
