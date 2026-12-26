English | [简体中文](README.zh-CN.md)

# Tacit for Android

Tacit records conversations that contain your voice when you're away from the computer. It transcribes them on the phone and syncs text to a Mac, Windows PC, or standalone Tacit Background service over an end-to-end encrypted connection. Pair with View permission to read the Timeline from all sources on the home screen. You can also enable AI summaries for individual conversations in Settings. Follow local recording laws and tell people before recording.

Tacit keeps temporary audio in encrypted storage on the phone. It writes a transcript to your records only if it recognizes the voice you confirmed as Me in the retained audio for that conversation. The home screen lists the Timeline or local conversations by day. Open an entry to read, copy, or delete it. Settings opens separate pages for recording, transcription, and other options.

On first launch, enable recording and grant microphone access. After the phone restarts or the system stops recording, reopen Tacit to resume. You can turn it off from the first row in Settings or from the notification. Listen to a sample and confirm your voice once. Download the speech models (about 280 MB) from the home screen, or in **Settings › Speech transcription**, where you can also import them from a verified local model directory. Transcription uses SenseVoice on the CPU. Supported Snapdragon 8 Gen 3 phones can use optional QNN acceleration with CPU fallback. For systems such as HyperOS, see **Settings › Background operation** for autostart and battery management.

Tacit stores records in a SQLCipher database and protects the key with Android Keystore. It strips sensitive material before writing records. Recordings and voice files use a random data key wrapped by Android Keystore. While unpaired, the records stay on the phone. If you enable **Phone conversation summaries**, Tacit sends transcripts of conversations that aren't Private to the OpenAI-compatible service you configure. The feature is off by default.

Download `Tacit-<version>.apk` from [GitHub Releases](https://github.com/JinSooo/tacit/releases). It requires an arm64 phone running Android 9 or later. To update, choose **Check for updates** under **Settings › Software update** or tap the update on the home screen. For a manual update, install the official APK over the existing app. It must have the same release signature and package name, `top.jinso.tacit`. See [Build and publish releases](../docs/installation.md#build-and-publish-releases). Licenses for bundled components and models, including libFLAC, `sherpa-onnx`, ONNX Runtime, FunASR, Qualcomm QNN, Phosphor, and LobeHub Icons, are in `app/src/main/assets/licenses/`.

## Connect to a computer

1. Create an invitation under **Settings › Devices › Add device › Phone** on your Mac, or **Settings › Devices & connections › Devices › Add device › Phone** on a Windows PC. View is the default permission. You can switch between Collect and View. The invitation is single-use and expires after 10 minutes.
2. On the phone, open **Settings › Connect to a computer**. Scan the QR code or paste the Invite link. Use **Tailscale** on this page for cross-network setup, **Direct address** for the host address and device port, or **Relay mailbox** to see the configuration supplied by the host.
3. Pairing also sends eligible transcripts already on the phone to this computer. When phone summaries are enabled, they follow once the computer confirms the transcripts. Deletions and corrections sync in both directions. View permission also brings the Background service's Timeline to the phone. The camera permission prompt appears only when you choose to scan.

Audio stays on the phone. If the background service has a confirmed voiceprint for Me, the phone uses it to recognize your voice. Otherwise it uses the voice you confirmed on the phone. The phone keeps its own recording retention setting after pairing. **Disconnect** removes the computer’s synced timeline and voice data. Original audio, transcripts, and voices confirmed on this phone stay available. If you only confirmed your voice on the computer, confirm it again on the phone to resume automatic transcription.

## Local recording format

When using Fast, you can remove an installed Precise model in **Settings › Free up space**. Tacit asks before downloading about 1.88 GB when you next need Precise. It removes a temporary download after a single conversation and keeps the model offline if you select Precise as the default.

New recordings use encrypted, lossless FLAC when it saves space. While charging, Tacit also tries lossless predictive coding on older recordings, including FLAC files. It keeps the smaller version only after verifying every sample on the phone. Android also compresses the encrypted timeline cache and offline search index. On Android 11 and later, it can load verified fast transcription and speaker models directly from a lossless archive. Follow the [recording, model storage and downgrade instructions](../docs/privacy-and-data.md#free-up-space-on-this-device) before returning to an older build.

## Build and verify

You'll need Android SDK 35, NDK 28.2.13676358, CMake 3.22.1, Git, JDK 17, cached Gradle dependencies, and both sherpa-onnx AARs in `app/libs/`. The app packages the QNN-compatible `arm64-v8a` AAR. The CPU AAR is the upstream dependency used to produce it. The first native build fetches pinned qwen-asr and libFLAC sources. CMake verifies the libFLAC archive against its pinned SHA-256. Model weights are downloaded only when requested in the app.

```sh
export JAVA_HOME=/opt/homebrew/opt/openjdk@17
export ANDROID_HOME="$HOME/Library/Android/sdk"
./scripts/verify.sh
```

Offline verification needs both AARs and cached qwen-asr and libFLAC sources for the selected build variant. For missing AARs, `scripts/prepare-speech.sh` prepares and verifies the pinned upstream artifacts. That step needs a network connection or a populated artifact cache. The app prepares the speech models separately.
