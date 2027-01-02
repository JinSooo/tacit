<!-- source: android/README.md @ 62f45cd99648cddd87459dc623b9d0e472a39701 -->

[English](README.md) | 简体中文

# Tacit for Android

Tacit 可以在 Android 手机上独立录音、转写和搜索。打开某一天的对话，就能逐句回听、复制文字或删除记录。想把手机转写和电脑上的工作放在一起，再连接 Mac、Windows 或自建后台。录音前请征得对方同意并遵守当地规定。

## 录第一场对话

录音在手机上加密保存，默认在本机转写。日常对话要先确认自己的声音，并在同一场里认出你累计说了至少 20 秒，才会自动转写整场。已确认的通话和会议即使你只听不说也可以转写。[录音与转写条件](../docs/zh/sources-and-recording.md#什么情况下会转写)

第一次打开时点“开启”授权并开始录音，手机重启或录音被系统停止后，需要重新打开 Tacit 才会继续录音。可以在设置或通知栏关闭录音。首次使用时试听并确认“这是我”。语音模型（约 280 MB）可在首页直接下载，也可在“设置 › 语音转写”下载或从已校验的本地模型目录导入。转写使用 SenseVoice CPU 模型，支持的骁龙 8 Gen 3 设备可选 QNN 加速并回退到 CPU。部分定制系统（如 HyperOS）的自启动和电量管理入口见“设置 › 后台运行”。

本地记录用 SQLCipher 加密。Android Keystore 保护数据库密钥和录音密钥。写入前会遮盖识别出的敏感内容。选择云端转写会把待转写的人声片段发给服务商。**手机对话总结** 默认关闭，开启后会把非私密对话的转写发给所选的 OpenAI 兼容服务。

[下载 Android 版](https://tacit.jinso.top/zh/download/#download-android)，需要 arm64 手机和 Android 9 或更新版本。安装过的用户可以在 **设置 › 软件更新** 点 **检查更新**。手动升级时用官方 APK 覆盖安装，保持同一签名和包名 `top.jinso.tacit`，不要先卸载。[升级与兼容性](../docs/zh/changelog.md#如何升级)

从相册、录音机或文件管理器分享图片、音频和视频到 Tacit。导入的原件和识别结果仅保存在这台手机上。文字识别内置简体、繁体中文和英文，语音转写使用本机模型。[导入和回看](../docs/zh/importing-media.md)

内置第三方组件及模型（libFLAC、`sherpa-onnx`、ONNX Runtime、FunASR、Qualcomm QNN、Tesseract4Android、tessdata_fast、Phosphor、LobeHub Icons）的许可证见 `app/src/main/assets/licenses/`。

## 连接电脑

> [!IMPORTANT]
> 只与可信电脑和手机配对。新电脑会收到仍可同步的旧转写。手机默认可查看和缓存获准访问的文字，询问是否使用电脑设置前还可能收到 API 密钥。[配对时共享什么](../docs/zh/android-and-sync.md#配对手机)

1. 在 Mac 或 Windows 的 **设置 › 设备 › 添加设备** 中选 **手机**。Windows 如提示 **允许连接**，先点它并确认。邀请限用一次，10 分钟内有效。
2. 在手机的 **设置 › 连接电脑** 扫码，或粘贴邀请链接后点 **连接**。跨网络连接时可在同页查看 Tailscale 说明和直连地址。
3. 核对连接的电脑和上次同步时间。手机同步符合条件的转写和总结，删除和修正双向同步。官方 Tacit Sync 默认中转端到端加密的消息，可关闭或自建。

配对不会把原始录音复制到电脑。手机保留自己的录音保留期。首次配对时如果采用了电脑上确认过的声音，手机会保留这份资料。**断开连接** 会移除共享时间线，手机自己的录音、转写、声音和设置仍在。

## 本机录音格式

使用快速转写时，可在 **设置 › 清理空间** 删除已有的精细转写模型。下次精细转写需确认下载约 1.88 GB。只为单场重转下载的临时模型用完会自动删除，设为默认的精细模型可离线使用。

Tacit 会尝试用 FLAC 无损压缩新录音，再加密保存。充电时，手机会分批尝试用无损预测编码压缩旧录音，包括已有的 FLAC 文件。只有文件更小、逐个采样点核对一致时才替换。手机还会压缩加密时间线缓存和离线搜索索引。Android 11 及以上版本可以直接从无损压缩包加载通过校验的快速转写和声纹模型。回退旧版前，请先阅读[录音和模型存储及回退说明](../docs/zh/privacy-and-data.md#清理本机空间)。

## 构建与验证

Android SDK 35、NDK 28.2.13676358、CMake 3.22.1、Git、JDK 17、已缓存的 Gradle 依赖，以及 `app/libs/` 下的两份 sherpa-onnx AAR。应用打包 arm64-v8a 的 QNN 兼容 AAR。CPU AAR 是生成它时使用的上游依赖。首次构建原生库会拉取固定版本的 qwen-asr 和 libFLAC 源码。CMake 会核对 libFLAC 压缩包的 SHA-256。只有在应用里主动选择后才下载相应权重。

还需要 Bun 和 Rust 1.97 或更高版本。运行 `rustup target add aarch64-linux-android`。Gradle 按 `native/nsh-mobile/Cargo.lock` 编译移动端 NSH 运行时，把共用阅读界面编译成字节码随应用打包。首次构建需要下载锁定的 Cargo 包和固定版本的 NSH 编译器。离线构建前请先缓存两者，Gradle 离线参数仅控制 Gradle 依赖解析。单独检查阅读界面可在仓库根目录运行 `bun scripts/mobile-ui.ts check`。

```sh
export JAVA_HOME=/opt/homebrew/opt/openjdk@17
export ANDROID_HOME="$HOME/Library/Android/sdk"
./scripts/verify.sh
```

离线验证需要本地已有两份 AAR，且所选构建变体已缓存 qwen-asr 和 libFLAC 源码。缺少 AAR 时，`scripts/prepare-speech.sh` 从固定的上游产物准备并校验依赖，这一步需要网络或已填充的产物缓存。语音模型在应用内单独准备。
