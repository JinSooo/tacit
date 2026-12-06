English | [简体中文](README.zh-CN.md)

# Tacit

Tacit puts your AI sessions, chats, and recordings on a searchable timeline so you can see what you did and find the original words.

[Download for Mac](https://tacit.jinso.top/en/download/#download-mac) · [Download for Android](https://tacit.jinso.top/en/download/#download-android) · [Read the docs](https://tacit.jinso.top/en/docs/)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="site/src/assets/product/mac-timeline-en-dark.png">
  <img src="site/src/assets/product/mac-timeline-en-light.png" width="1200" height="820" alt="Tacit on Mac showing a daily overview and the activities behind it" decoding="async">
</picture>

*Real interface, sample data.*

## Start with one device

- **Mac only.** Follow your AI sessions, chats, and recordings in a daily timeline. [Get started on Mac](docs/trial-guide.md)
- **Android only.** Record and transcribe conversations on your phone without a computer. [Use Android on its own](docs/android-and-sync.md#use-android-on-its-own)
- **One timeline on both.** Pair your Mac and Android phone to see records from both devices in one timeline. [Connect your devices](docs/android-and-sync.md#pair-your-phone)

## Read the original words

Open an activity to read the AI session, chat, or conversation it came from. Search for a phrase you remember, view all records for a day, or open a project to see its progress. [Timeline, search, and projects](docs/timeline-and-projects.md)

## Let AI look up your records

Recording and reading work on their own. To let AI look up records, open **Settings › AI** on Mac and connect Claude Code, Codex, Claude Desktop, Antigravity, or another tool that supports MCP. Ask what you decided last time or where a project left off, then check the source record. [Connect AI tools](docs/ai-tools-and-models.md)

## Where your data lives

Tacit encrypts records and audio on your device. It reads screen text in memory and discards the screenshots. Sync is end-to-end encrypted. The optional relay mailbox carries encrypted messages.

A cloud model receives relevant text when you use it for summaries. Records an AI tool retrieves enter that tool’s session. Tacit collects no telemetry. The website host can see the IP address of update checks. [Privacy and data](docs/privacy-and-data.md)

## Downloads, updates, and support

- [Download page](https://tacit.jinso.top/en/download/) for Apple silicon Macs on macOS 14 or later and arm64 phones on Android 9 or later.
- [Mac upgrade instructions](docs/installation.md#mac) and [Android updates](android/README.md). The current development focus is Mac and Android.
- [Existing Windows version](https://tacit.jinso.top/en/download/#download-windows), [Windows updates](docs/windows.md#update-tacit), and [self-hosted server with Docker](docs/server-deployment.md).
- [Release history and notes](https://github.com/JinSooo/tacit/releases), [FAQ](docs/faq.md), and [troubleshooting](docs/troubleshooting.md).

## Contribute

The Mac app is in [collector/](collector/), Android in [android/](android/), the background service in [hub/](hub/), and the website in [site/](site/). See [building from source](docs/installation.md#install-from-source) and the [repository checks](AGENTS.md#验证与发布). Run the shared checks with `bun run verify`.

Tacit is available under the [MIT License](LICENSE).
