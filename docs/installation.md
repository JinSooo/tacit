English | [简体中文](zh/installation.md)

# Installation, the Background service, and releases

To install the app, follow the [Mac](trial-guide.md), [Windows](windows.md), or [Android](android-and-sync.md) guide. Already have Tacit? See [how to update](changelog.md#how-to-update). The rest of this page covers the app bundle, source builds and publishing releases.

## Inside the app bundle

`Tacit.app` includes everything the Background service needs, including Bun. It runs independently of the source checkout.

| Path | Contents |
| --- | --- |
| `Contents/MacOS/Tacit` | Menu bar app and capture |
| `Contents/Frameworks/libtacit_mac_ui.dylib` | NSH engine and embedded UI bytecode. Background services continue after the window closes. |
| `Contents/MacOS/ra-audio-worker` | On-device transcription process |
| `Contents/Helpers/Tacit` | Background runtime (Bun). The build uses an official signed Bun distribution, renames it, and re-signs it with Tacit's certificate while keeping its entitlements. macOS therefore names Tacit in background item alerts. |
| `Contents/PlugIns/TacitWidget.appex` | Medium and large desktop widgets, signed with the app's certificate |
| `Contents/PlugIns/TacitShare.appex` | Share-menu entry that receives chats forwarded from WeChat, signed with the app's certificate |
| `Contents/Resources/runtime/` | A snapshot of the Background service, summary jobs, built-in Sources, and Web view |
| `Contents/Resources/uninstall.sh` | Uninstaller |

The Mac uninstaller keeps local data and Keychain keys by default. Starting with Mac 0.36.1, it warns that some keys may remain only if you confirm deletion of local data and it encounters an error deleting Keychain items. If you see that warning, open Keychain Access and check the database and audio keys under `tacit` and `record-anything`.

## First launch and upgrades

Open Tacit from Applications (`/Applications` or `~/Applications`). If launched from the disk image or from a temporary location assigned by macOS, Tacit asks you to drag it into Applications and quits before registering the Background service.

Each time the app opens from Applications it runs `bun runtime/hub/src/cli.ts setup --app <app-path>` in the background, with output in `logs/setup.log`. See `hub/src/setup.ts`.

- If the app path or build number differs from `app-setup.json`, setup creates the data directory, creates or reads the database key in Keychain, and checks that the database opens. It also updates `collector.json` and moves existing Claude Code and Codex connections to the new path.
- Setup writes three LaunchAgents, `top.jinso.tacit.hub`, `top.jinso.tacit.distill`, and `top.jinso.tacit.collector`. If their definitions change or full setup just ran, it restarts the Background service and the summary process and waits for the service health check.
- The Background service and summary process start with the login shell's `PATH` and add common install locations so they can find the signed-in `codex` and `claude` commands. Stable command paths take priority, so CLI upgrades that only change a symlink target need no setup. If you install a CLI later, reopen Tacit.
- With launch at login turned off, the LaunchAgent files stay in `launch-agents/` in the data directory. Upgrades keep that preference.

The summary process checks for work every 15 minutes. If it exits unexpectedly, launchd restarts it at least 60 seconds after the previous launch. It runs in the background with low I/O priority and a nice value of 10. Logs are in `~/Library/Application Support/tacit/logs/`. The summary configuration is in `models.json` in the data directory. Without this file, Tacit uses the local Claude CLI sign-in, with Haiku for Live and Sonnet for Hourly roundup and Daily timeline; if only Codex is installed on this Mac (without Claude Code), setup automatically configures Codex instead. Each CLI manages its own credentials.

Background network requests (model calls, speech model downloads, and relay sync) automatically use macOS HTTP/HTTPS system proxy settings, so you don't need to configure a proxy in Terminal. PAC auto-proxy is not supported yet; switch your proxy app to System Proxy / Global or TUN mode if needed.

If the Background service fails before it starts listening, `hub-startup-error.json` records the time, error code, and description in the data directory. A successful start clears the file. `logs/setup.log` rotates at 5 MiB and keeps the two most recent copies.

## Speech models

The first time you enable recording, Tacit uses `cli.ts audio-models` to download the basic speech models (about 280 MB) into `models/` in the data directory. It verifies each file's SHA-256 before moving it into place. See `hub/src/audio-models.ts`. Each file has three identical sources: ModelScope (fast from mainland China), Tacit's own GitHub Release mirror (`models-v1`), and either `sherpa-onnx` on GitHub (VAD, speaker) or Hugging Face (SenseVoice). Tacit first fetches a small piece from each, then downloads from the fastest and moves to the next if one fails or its checksum doesn't match. The ~1 GB `sherpa-onnx` archive on GitHub is the last resort. The recording status shows the reason for a failed download. Tacit retries when recording next starts, after a 60-second wait.

## Install from source

Source builds need the Xcode command-line tools, Bun, and Rust. Build with `cd collector && ./swift.sh build`. The first build prepares the UI dependencies and pinned NSH toolchain. Run `./swift.sh test` to test. The packaged app requires no developer tools.

`./install.sh` prepares the inference libraries using `scripts/fetch-audio-lib.sh`, builds the Web view, builds and signs the app, installs it in Applications, and runs the same `setup` command. It also opens the menu bar app. Before an upgrade, the script checks the signature and saves the existing bundle, LaunchAgents, and capture configuration in `install-rollback` in the data directory.

If the upgrade or Background service setup fails, the script restores the previous app and LaunchAgents and tries to reload the previously running jobs.

Run `RA_NO_DISTILL=1 ./install.sh` to disable automatic summaries. Tacit keeps this setting when you reopen the app. Run `./install.sh` without the variable to resume automatic summaries.

## Desktop widgets

After opening Tacit from Applications, right-click the desktop, choose **Edit Widgets**, search for Tacit, and add the Tacit Timeline widget. Clicking the widget opens today's Timeline. The app checks today's summaries at startup, on wake, when records change, and every 10 minutes. Changes trigger a widget refresh.

Tacit writes today's activity periods and recent activities to `~/Library/Application Support/tacit/widget/today.json` for the medium and large widgets. The snapshot includes the Day overview when available. The large widget displays four or five activities. The widget sandbox has read-only access to the directory. At midnight or when the app runs again, Tacit removes the snapshot from the previous day. Uninstalling clears the widget directory even if you keep your records.

To verify widgets on a fresh Mac with System Integrity Protection enabled, first make sure today has a visible activity, then add a widget from the gallery. Check that adding and refreshing it works without a prompt to access other apps' data. Compare the content with today's Timeline and verify that clicking the widget opens the correct day and that the previous day's snapshot is cleared.

## Build and publish releases

Mac, Android, and Windows have separate releases and version numbers. Release whichever platform changed. The Mac installer and the Docker image contain the same Background service and share a version. Compatibility among Mac, Windows, and Android depends on the device protocol version `v` in section 6 of the [API contracts](contracts.md) (Chinese). If a protocol change breaks compatibility, give the minimum compatible version for the other platform in the release notes.

The update scripts download the installer and its `.sha256` or `.sig` file from GitHub and compare both with the local files. Mac and Windows also verify the update signature against the public key in the app. If a check fails, the scripts stop before uploading a mirror or editing the site.

| Platform | Source |
| --- | --- |
| Mac | `site/src/latest.json` supplies `mac.version` and the `mac.url` release page. Download buttons link straight to `Tacit-<version>.dmg` on that release. `site/src/appcast.json` supplies the in-app update feed `appcast.xml` and must name the same version. |
| Windows | `site/src/latest.json` supplies `windows.version` and the `windows.url` release page. Download buttons link straight to `Tacit-<version>-setup.exe` on that release. `site/src/windows-update.json` supplies the signed in-app updater manifest and must name the same version. |
| Android | The page and the phone use `android.version` and `android.apk` in `site/src/latest.json`. The packaging script checks the APK version against `android/app/build.gradle.kts`. |
| Docker | The Mac release tag builds the image. Once the image is available, set the default version in `hub/compose.yaml` to match `mac.version` in `site/src/latest.json`. |

After publishing the package, run the platform’s update script and then `bun site/build.ts`. Both languages use the versions in the published feed. Preparing a new build leaves the current download links intact.

### App release notes

Use the title `Tacit v<version> - <platform>`, with `Mac`, `Windows`, or `Android` as the platform. For a stable release such as 1.0.0, leave **Pre-release** unchecked. The commands below verify that the tag already exists on GitHub. Only the Mac release uses the repository’s **Latest** label. Each app checks its own update feed. For a preview, use `--prerelease --latest=false` instead of the stable release’s `--latest` setting. Model downloads (`models-v<N>`) follow their own naming scheme.

Write the Markdown file passed to `--notes-file` in English first, then Chinese. Use the same changes in the same order. Describe what someone using the app will notice. One fix needs only one bullet. End each language section with the steps someone on the previous version can take to install or upgrade. If older versions need a different route, give the cutoff and the exact installer filename.

For example, a fictional Windows release titled `Tacit v1.2.3 - Windows` could use the following body.

```markdown
## What's new

- Opening a search result now takes you to the matching message.

To upgrade from 1.2.2, run `Tacit-1.2.3-setup.exe` from this release.

---

## 更新内容

- 点开搜索结果，现在会直接跳到匹配的那条消息。

从 1.2.2 升级时，下载并运行本页的 `Tacit-1.2.3-setup.exe`。
```

After publishing, read back the public title and body. Check both language sections and match any installer filename to the uploaded assets.

### Mac

1. Update the version in `package.json`, `CFBundleShortVersionString` in `collector/build.sh`, and `serverInfo` in `hub/src/agent-cli/mcp.ts` and its test. The consistency test is `scripts/release-version.test.ts`. Leave the `mac` entry in `site/src/latest.json` alone; step 4 changes it. Commit and tag `mac-v<version>`.
2. On a Mac with the signing certificate, the in-app update key `~/.config/tacit/sparkle-ed25519.key`, and [uv](https://docs.astral.sh/uv/) installed, run `scripts/release-dmg.sh`. It requires a clean working tree and the tag on the current commit. It uses `uvx` to run a pinned version of dmgbuild for the disk image layout. It writes `dist/Tacit-<version>.dmg`, its `.sha256` file, and the Sparkle signature `.sparkle`. It verifies the code signature, bundled runtime, and update key from the mounted image. `collector/build.sh` stamps `CFBundleVersion` with the UTC build time (14 digits) and puts the commit in `TacitCommit`. Sparkle refuses to install an app whose `CFBundleVersion` is not larger than the installed one, so the script also checks this format.
3. Push the tag and upload both files to the release.

   ```sh
   gh release create mac-v<version> dist/Tacit-<version>.dmg dist/Tacit-<version>.dmg.sha256 --verify-tag --latest --title "Tacit v<version> - Mac" --notes-file <notes-file>
   ```

   Pushing `mac-v<version>` triggers `.github/workflows/hub-image.yml` to publish the image to `ghcr.io/jinsooo/tacit-hub:<version>` and `:latest`. Check the workflow result in Actions.
4. Once the installer is on the release, run `bun scripts/publish-mac-update.ts`. It checks the installer and updates the `mac` entry in `site/src/latest.json` and `site/src/appcast.json` to the new version. Commit, then build and deploy the website. See the [site README](../site/README.md).
   Tacit checks `https://tacit.jinso.top/latest.json` daily and shows Update available on the Timeline if the published version is newer. The version row in Settings › General also checks on demand. The request includes no cookies or device details. Failed checks stay quiet. Update hands off to [Sparkle](https://sparkle-project.org), which reads `appcast.xml`, downloads the installer, checks it against the public key in the app, replaces the app, and relaunches it. Tacit 0.7.4 and earlier lack Sparkle and still open the download.

From 0.7.10 or earlier, the first upgrade to 0.8.0 or later requires the DMG. Quit Tacit, replace it in Applications, and grant the collection permissions you use again when prompted. In-app updates resume after that.

### Windows release steps

1. Set the same version in `windows/src-tauri/tauri.conf.json`, `windows/package.json`, and the `[package]` section of `windows/src-tauri/Cargo.toml`. Update the `tacit` entry in `windows/src-tauri/Cargo.lock` to match. Commit and tag `windows-v<version>`.
2. On a Windows x64 build machine, install Visual Studio 2022 Build Tools with **Desktop development with C++**, a Windows SDK, CMake and the C++ Clang tools for Windows (ClangCL). Install Rust with the MSVC toolchain, Git and Bun 1.4.5 or later. The Windows UI build uses the NSH CLI version pinned in `windows/scripts/nsh.ts`. If that version is missing, the build uses `curl` and `tar` to download, verify and unpack the SDK from GitHub Releases. Run the following in PowerShell from a clean checkout of the tag. Replace the placeholder with the release version.

   ```powershell
   bun scripts/release-windows.ts <version> --sign-on-mac
   ```

   The script verifies the recording libraries, bundles the Background service and a pinned Bun runtime, and prints the installer’s SHA-256. Copy the `.exe` into `dist/windows/` on the Mac at the same commit. Check the hash against the Windows output before signing with Tauri.

   ```sh
   cd windows
   bun install --frozen-lockfile
   shasum -a 256 "../dist/windows/Tacit-<version>-setup.exe"
   bun x tauri signer sign -f "$HOME/.config/tacit/tauri-updater.key" "../dist/windows/Tacit-<version>-setup.exe"
   cd ..
   ```

   The signature is saved alongside the installer with the suffix `.exe.sig`. Use `--e2e` builds only in isolated test environments.
3. Push the tag and upload both files to the GitHub Release with their original names. Use the title `Tacit v<version> - Windows`.

   ```sh
   gh release create windows-v<version> dist/windows/Tacit-<version>-setup.exe dist/windows/Tacit-<version>-setup.exe.sig --verify-tag --latest=false --title "Tacit v<version> - Windows" --notes-file <notes-file>
   ```

4. From the repository root on the Mac, run the following command. It reads the installer and its signature from the same directory, checks the GitHub assets, and publishes and verifies the ModelScope mirror. Omit the signature path if both files are in `dist/windows/`.

   ```sh
   bun scripts/publish-windows-update.ts <version> "<signature-file-path>"
   ```

   The script verifies the installer, updates the `windows` entry in `site/src/latest.json`, and writes `site/src/windows-update.json`. Commit these changes, run `bun site/build.ts`, then deploy the site. Check that the deployed `/latest.json` and `/windows-update.json` report the same Windows version and that the manifest links to the released installer. [Site deployment instructions](../site/README.md#deployment)

Keep the update private key at `~/.config/tacit/tauri-updater.key` on the Mac and store a backup offline. Keep it out of Git. The key must match the public key bundled with installed versions for in-app updates to work.

### Android

1. Update `versionName` in `android/app/build.gradle.kts` and increment `versionCode`. Commit and tag `android-v<version>`.
2. Run `scripts/release-apk.sh` with the release signing key configured, a clean working tree, and the tag on the current commit. It writes `dist/Tacit-<version>.apk` and its `.sha256` file. The APK targets `arm64-v8a`.
3. Push the tag and upload both files to the release.

   ```sh
   gh release create android-v<version> dist/Tacit-<version>.apk dist/Tacit-<version>.apk.sha256 --verify-tag --latest=false --title "Tacit v<version> - Android" --notes-file <notes-file>
   ```

4. Once the APK is available on GitHub, run `bun scripts/publish-android-update.ts`. It checks the APK and its checksum file against the local build, then writes the version, download URL and SHA-256 to `site/src/latest.json`. Commit the change, build the site and deploy it. Check that both download pages link to the APK and that the live `/latest.json` contains its checksum.

   The phone checks this feed daily and shows an available update on the timeline. Recording problems take priority. You can also choose **Check for updates** under **Settings › Software update**. The request includes no cookies or device details. The app downloads and verifies the APK before handing it to the Android installer. If the feed lacks a usable APK URL or checksum, it opens the release page for a manual download.

macOS accessibility, screen recording, and microphone permissions are tied to Tacit's self-signed certificate. Android upgrades likewise require the same release signing key. Back up both offline. The release scripts fail if the signing material is missing. Android debug builds fall back to the default debug key when the release key is unavailable.
