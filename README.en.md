<!-- source: README.md @ 1fe8be567f4e4f924d42094fe64064bcd763dc65 -->

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/readme/mark-dark.png">
    <img src="assets/readme/mark-light.png" width="168" alt="Tacit">
  </picture>
</p>

<p align="center"><a href="README.md">简体中文</a> · <b>English</b></p>

<h2 align="center">Your conversations on&nbsp;one&nbsp;timeline</h2>

<p align="center">Search recordings, AI sessions and chats.<br>Connect Claude Code or Codex over MCP to find past decisions in a new&nbsp;chat.</p>

<p align="center">
  <a href="https://tacit.jinso.top/en/download/"><b>Download</b></a> ·
  <a href="https://tacit.jinso.top/en/#film">▶ 39s demo</a> ·
  <a href="https://tacit.jinso.top/en/">Site</a> ·
  <a href="https://tacit.jinso.top/en/docs/">Guides</a>
</p>

<p align="center">
  <picture>
    <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="assets/readme/excerpt-en-dark.png">
    <source media="(max-width: 600px)" srcset="assets/readme/excerpt-en-light.png">
    <source media="(prefers-color-scheme: dark)" srcset="assets/readme/hero-en-dark.png">
    <img src="assets/readme/hero-en-light.png" width="860" alt="In the 15:23 interview on the Mac timeline, a guest explains why names matter in a meeting transcript.">
  </picture>
</p>

## Why Tacit

Imagine you’re building Echo, a fictional meeting app. You need to choose a model for live captions. This morning you tested two models in Claude Code. This afternoon you interviewed a customer and recorded it on your phone.

Search Tacit for **captions** to see both records.

> **09:36 to 09:47 · Claude Code**<br>
> The smaller model’s captions appeared two seconds sooner. The larger model got more names right.
>
> **15:23 to 15:24 · Phone recording**<br>
> I need captions that keep up. In the transcript, get the names right.

Open the recording and read two lines further. The guest explains what a wrong name can cost the team. “We can’t tell who’s following up.”

## Get started

Tacit is free and open source. No account is required. You can record, search and read your history without a model for summaries.

**Moving to a new computer?** Choose **Restore from backup…** before you start recording or pair a device. Tacit can only restore into an empty database.

**Using your own cloud drive?** Sync a dedicated folder with a drive app such as Google Drive, or upload one encrypted file to a service such as Baidu Netdisk. For audio from a phone or linked computer, [confirm on each device and save its key separately](docs/privacy-and-data.md#what-can-i-recover-if-only-one-device-has-backups-on). Each sends its own encrypted file to the main computer’s drive folder.

| Download | First steps |
| --- | --- |
| [Mac](https://tacit.jinso.top/en/download/#download-mac) · Apple silicon, macOS 14+ | Drag Tacit into Applications. If macOS can’t verify the developer, see the [Mac installation guide](docs/trial-guide.md). |
| [Windows](https://tacit.jinso.top/en/download/#download-windows) · x64, Windows 10 (1809+) or Windows 11 | Run the installer and open Tacit from Start. The installer is unsigned. See the [Windows guide](docs/windows.md) for details. |
| [Android](https://tacit.jinso.top/en/download/#download-android) · arm64, Android 9+ | Install the APK, enable recording, download the speech models and confirm your voice. [Use your phone on its own](docs/android-and-sync.md#use-android-on-its-own) or [pair it with a computer](docs/android-and-sync.md#pair-your-phone). |

**Try a search on your computer.** For a fresh start, [review recording and privacy](#where-your-records-go), choose **Start recording** and grant the permissions you want. On the timeline, press **⌘N** on Mac or **Ctrl+N** on Windows. Save a note that says “Try live captions on Friday.” Search for **captions** and open the result to read your note.

[Download mirrors](https://tacit.jinso.top/en/download/) · [Updates and changelog](docs/changelog.md#how-to-update) · [FAQ](docs/faq.md) · [Troubleshooting](docs/troubleshooting.md)

## Ask an AI assistant to check your records

On Mac or Windows, [connect an MCP client](docs/ai-tools-and-models.md) under **Settings › AI**. Suppose you start a new chat about Echo.

> Which model should we use for live captions?

An assistant that looks up the two records can use both the test results and the interview to answer.

> Use the smaller model for live captions. Afterward, let the larger model check names.

The assistant decides when to search. Review its queries in **Settings › Privacy › What AI has read**. [Other devices can query by URL](docs/ai-tools-and-models.md#connect-by-url-on-this-computer-or-another-device) with read-only access. A local command connection can also append text or [import local images, audio and video](docs/importing-media.md) at your request. Assistants that can run the local `tacit` command can also mark tasks done or rename projects. Check the requested action before granting access.

## Where your records go

- **Audio and chats.** Recording is on by default on Mac and Windows. Tacit downloads about 280 MB of speech models on first use. Get everyone’s consent before recording. Transcription runs on the device by default. Cloud transcription sends speech clips to your provider. WeChat capture is off by default and covers only the open chat when enabled.
- **Local storage.** Records and audio are encrypted on your devices. On a new desktop installation with a local hub, screen capture saves encrypted images of the active window for 30 days by default. Online image descriptions require separate consent and send images even when saving is off. Tacit masks secrets it recognizes before saving text, but it can miss some.
- **AI services.** Automatic summaries may use an existing Claude Code or Codex sign-in. This can send relevant text to your provider and use your quota even without MCP. Records an assistant retrieves become part of its conversation.
- **Sync and backups.** Official Tacit Sync relays end-to-end encrypted messages by default after the first pairing. You can self-host it or turn it off. Encrypted cloud backups can include private records and audio. Pair only with devices you trust and store recovery keys separately.

Tacit collects no telemetry. Update checks send no device information, though the host sees the request’s IP address.

[What Tacit records](docs/sources-and-recording.md) · [Data and privacy](docs/privacy-and-data.md) · [Self-hosting](docs/server-deployment.md)

## Development

| Directory | Contents |
| --- | --- |
| [`collector/`](collector/) | Mac app with a native NSH interface and Swift services |
| [`windows/`](windows/) | Windows app with a native NSH interface, Rust and Tauri 2 |
| [`android/`](android/README.md) | Android app in Kotlin and Jetpack Compose |
| [`hub/`](hub/README.md) | Bun service for encrypted storage, summaries and MCP |
| [`relay/`](relay/README.md) | Relay mailbox for Cloudflare Workers or Docker |
| [`site/`](site/README.md) | The [website](https://tacit.jinso.top/en/) and bilingual documentation |
| `packages/`, `plugins/`, `schema/` | Shared record types, built-in sources and cross-platform fixtures |

On an Apple silicon Mac, install [Bun](https://bun.sh), [Rust](https://rustup.rs/), and the Xcode command-line tools first. The installer replaces the local app and restarts its services.

```sh
git clone https://github.com/JinSooo/tacit.git
cd tacit
./install.sh
```

Pull the new version and rerun `./install.sh` to upgrade. See [Install from source](docs/installation.md#install-from-source) for details. Run the shared checks with `bun run verify`. Repository rules are in [AGENTS.md](AGENTS.md).

## License

Tacit is open source under the [GNU AGPL-3.0 license](LICENSE). Individuals and companies can use, modify, and self-host it for free. If you distribute a modified version, or let others use it over a network, you must make your modified source code available under the same license. For use without these terms, contact the author for a separate license. Versions released before this change remain under the license they were released with (FSL-1.1-MIT or MIT). As an additional permission under section 7 of the AGPL-3.0, you may combine and distribute Tacit with the Qualcomm QNN runtime libraries (Qualcomm AI Engine Direct) without providing their source code under the AGPL-3.0. Third-party dependencies, fonts, and downloaded models have their own licenses. See the [bundled Phosphor license](collector/Resources/Phosphor/LICENSE).
