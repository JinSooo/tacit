<!-- source: README.md @ 2e0ed5895bf99a716b911f8b1e7731c194866815 -->

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/readme/mark-dark.png">
    <img src="assets/readme/mark-light.png" width="160" alt="Tacit">
  </picture>
</p>

<h3 align="center">Your AI sessions, chats and recordings, on one timeline.</h3>

<p align="center">Open any moment to read the original words, and let any AI tool look up where you left off over MCP.</p>

<p align="center">
  <a href="https://tacit.jinso.top/en/download/"><b>Download</b></a> ·
  <a href="https://tacit.jinso.top/en/">Website</a> ·
  <a href="https://tacit.jinso.top/en/docs/">Docs</a> ·
  <a href="docs/changelog.md">Changelog</a>
</p>

<p align="center"><sub>macOS 14+ on Apple silicon · Android 9+ (arm64) · MIT License · <a href="README.md">简体中文</a></sub></p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/readme/hero-en-dark.png">
    <img src="assets/readme/hero-en-light.png" width="100%" alt="The December 2 timeline with a recording opened to its original words, next to an AI tool looking up the same day through MCP">
  </picture>
</p>

## What Tacit records

Open it once and it keeps recording. Each day the model you choose sorts it out: an overview of the day, related records grouped together, and the original words kept with each part.

- **AI sessions**: what you say and the AI’s final replies across your local AI tools.
- **WeChat**: the chat open on your Mac. Off until you turn it on.
- **Recordings**: conversations recorded on your Mac or phone, transcribed on the device.
- **Screen and web**: searchable, but only used to mark time when Tacit sorts your day.

[Sources and recording](docs/sources-and-recording.md)

## Read the original words

Open an activity to read the AI session, chat, or conversation it came from. Search for a phrase you remember, view every record for a day, or open a project to see its progress and what’s still open. Summaries can miss details, so the original is always one click away. [Timeline, search, and projects](docs/timeline-and-projects.md)

## Let AI tools look up your records

Recording and reading back work without AI. Tacit provides a local MCP server: use **Settings › AI** on Mac for one-click setup with common tools, or copy the config for any MCP client. Then ask in your own words:

> What did I work on yesterday afternoon?
>
> What did we decide last time, and what’s still open?
>
> Save the decisions from this conversation.

AI tools read your records and add one only when you ask. They can’t change or delete existing records, and every lookup appears under **Settings › Privacy › What AI has read**. [Connect AI tools](docs/ai-tools-and-models.md)

## Start with one device

- **Mac only.** Follow your AI sessions, chats, and recordings in a daily timeline. [Get started on Mac](docs/trial-guide.md)
- **Android only.** Record and transcribe conversations on your phone without a computer. [Use Android on its own](docs/android-and-sync.md#use-android-on-its-own)
- **One timeline on both.** Pair your Mac and Android phone to see records from both devices in one timeline. [Connect your devices](docs/android-and-sync.md#pair-your-phone)

## Where your data lives

Records and audio are encrypted on your devices. Tacit reads screen text in memory and discards the screenshot right away.

- **Audio**: transcribed on the device by default. You choose how many days the encrypted original is kept.
- **Private keys**: replaced with a placeholder before anything is written, so they never reach disk.
- **Sync**: end-to-end encrypted between your devices. The optional relay mailbox only carries encrypted messages.
- **Models and AI tools**: if you choose a cloud model for summaries, it receives the relevant text. Records an AI tool retrieves enter that tool’s session.

Tacit collects no telemetry. Update checks carry no device information, but the website host can see their IP address. [Privacy and data](docs/privacy-and-data.md)

## Download and install

- [Download page](https://tacit.jinso.top/en/download/) for Apple silicon Macs on macOS 14 or later and arm64 phones on Android 9 or later. If macOS blocks the first launch, look for **Open Anyway** under **System Settings › Privacy & Security**. [Mac setup and first launch](docs/trial-guide.md)
- [Mac upgrade instructions](docs/installation.md#mac) and [Android updates](android/README.md).
- Current development focuses on Mac and Android. The [existing Windows version](https://tacit.jinso.top/en/download/#download-windows) and a [self-hosted server with Docker](docs/server-deployment.md) remain available.
- [FAQ](docs/faq.md) and [troubleshooting](docs/troubleshooting.md).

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

[Install from source](docs/installation.md#install-from-source). Run the shared checks with `bun run verify`. Repository rules are in [AGENTS.md](AGENTS.md).

## License

Tacit is available under the [MIT License](LICENSE). Third-party dependencies, fonts, and downloaded models have their own licenses. See the [bundled Phosphor license](collector/Resources/Phosphor/LICENSE).
