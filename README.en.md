<!-- source: README.md @ f48f0eef8c8dc58158322e00fe4e3e0a7b85f31b -->

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/readme/mark-dark.png">
    <img src="assets/readme/mark-light.png" width="168" alt="Tacit">
  </picture>
</p>

<p align="center"><a href="README.md">简体中文</a> · <b>English</b></p>

<h3 align="center">Find the conversation behind a decision.</h3>

<p align="center">Your AI conversations, chats and recordings in one daily timeline, encrypted on your devices.</p>

<p align="center">
  <a href="https://tacit.jinso.top/en/download/"><b>Download</b></a> ·
  <a href="https://tacit.jinso.top/en/">Website</a> ·
  <a href="https://tacit.jinso.top/en/docs/">Quick start</a>
</p>

<p align="center">
  <picture>
    <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="assets/readme/excerpt-en-dark.png">
    <source media="(max-width: 600px)" srcset="assets/readme/excerpt-en-light.png">
    <source media="(prefers-color-scheme: dark)" srcset="assets/readme/hero-en-dark.png">
    <img src="assets/readme/hero-en-light.png" width="752" alt="The 1:10 pm recording on the Mac timeline. “Let’s start with one offline download per province.”">
  </picture>
</p>

## Why Tacit

You settled on a plan in a meeting and worked through the details in several AI chats. A week later, you remember a phrase, but where did you say it?

- **Browse by day.** On Mac, Tacit can read sessions from ten tools including Claude Code and Codex. WeChat capture is off by default and covers the open chat on Mac when enabled.
- **Check the original.** Search for a phrase and open the matching activity to read the conversation or transcript.
- **Resume the work.** Ask a connected assistant to look up the last decision and its source in a new chat.

## Get started

| Device | Install and try it |
| --- | --- |
| [Download for Mac](https://tacit.jinso.top/en/download/#download-mac) · Apple silicon, macOS 14+ | Open the DMG, drag Tacit to Applications, launch it and click **Start recording**. Grant permissions for the sources you want. If macOS blocks the app, follow the [Mac guide](docs/trial-guide.md). |
| [Download for Android](https://tacit.jinso.top/en/download/#download-android) · arm64, Android 9+ | Install the APK, enable recording, download the speech models and confirm your voice. [Record and transcribe on your phone](docs/android-and-sync.md#use-android-on-its-own) without a computer. |

On Mac, select an activity on today’s timeline to read the original. If it’s empty, press **⌘N**, write a note, save it and open it. [Pair your phone](docs/android-and-sync.md#pair-your-phone) for a shared timeline.

[Download mirrors](https://tacit.jinso.top/en/download/) · [Updates and changelog](docs/changelog.md#how-to-update) · [FAQ](docs/faq.md) · [Troubleshooting](docs/troubleshooting.md)

## Ask an AI assistant to check your records

On Mac, connect an MCP-compatible tool in **Settings › AI**. For the recording above, try this question.

> Search Tacit for “province”. Did we decide to offer offline maps by province or by city in the first release? Show me the original conversation.

The 1:10 pm recording reads, “Let’s start with one offline download per province.” The assistant decides whether to query Tacit. Check its read history in **Settings › Privacy**. Tools can append records on explicit request but cannot change or delete existing ones. [Connection guide](docs/ai-tools-and-models.md)

## Where your records go

- Records and audio are encrypted on your devices. Screenshots stay in memory for text recognition. Tacit masks recognized secrets before saving, but it can miss some.
- Transcription runs on your device by default. Cloud transcription sends speech clips to your provider. Cloud summaries send relevant text. Retrieved records enter the assistant’s conversation. Model providers may charge for usage.
- Sync is end-to-end encrypted. The optional relay handles encrypted messages only. Tacit collects no telemetry. Update checks send no device information, though the hosting provider sees the request’s IP address.

[Data and privacy](docs/privacy-and-data.md) · [Self-hosting](docs/server-deployment.md) · [Existing Windows releases](docs/windows.md)

## Development

| Directory | Contents |
| --- | --- |
| [`collector/`](collector/) | Mac app in Swift and SwiftUI: capture, recording, on-device transcription, and widgets |
| [`android/`](android/README.md) | Android app in Kotlin: recording, transcription, encrypted sync, and the timeline |
| [`hub/`](hub/README.md) | Background service in Bun: encrypted database, summaries, and MCP |
| [`relay/`](relay/README.md) | Relay mailbox for Cloudflare Workers or Docker |
| [`site/`](site/README.md) | The [website](https://tacit.jinso.top/en/), static with no dependencies |
| [`windows/`](windows/) | The existing Windows app in Tauri |
| `packages/`, `plugins/`, `schema/` | Shared record types, built-in sources, and cross-platform fixtures |

On an Apple silicon Mac, install [Bun](https://bun.sh) and the Xcode command-line tools first. The installer replaces the local app and restarts its services.

```sh
git clone https://github.com/JinSooo/tacit.git
cd tacit
./install.sh
```

Pull the new version and rerun `./install.sh` to upgrade. See [Install from source](docs/installation.md#install-from-source) for details. Run the shared checks with `bun run verify`. Repository rules are in [AGENTS.md](AGENTS.md).

## License

Tacit is available under the [MIT License](LICENSE). Third-party dependencies, fonts, and downloaded models have their own licenses. See the [bundled Phosphor license](collector/Resources/Phosphor/LICENSE).
