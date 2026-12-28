<!-- source: README.md @ e42f56c1b5b072372c1abe5c305bd94f3c6a4fa0 -->

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/readme/mark-dark.png">
    <img src="assets/readme/mark-light.png" width="168" alt="Tacit">
  </picture>
</p>

<p align="center"><a href="README.md">简体中文</a> · <b>English</b></p>

<h3 align="center">One word brings it back.</h3>

<p align="center">Search chats, transcripts and AI conversations on one timeline. Open any match to read it in context. Records are encrypted on your device.</p>

<p align="center">
  <a href="https://tacit.jinso.top/en/download/"><b>Download</b></a> ·
  <a href="https://tacit.jinso.top/en/#film">▶ Watch Tacit in action (39s)</a> ·
  <a href="https://tacit.jinso.top/en/">Website</a> ·
  <a href="https://tacit.jinso.top/en/docs/">Quick start</a>
</p>

<p align="center">
  <a href="https://tacit.jinso.top/en/#film">
    <picture>
      <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="assets/readme/excerpt-en-dark.png">
      <source media="(max-width: 600px)" srcset="assets/readme/excerpt-en-light.png">
      <source media="(prefers-color-scheme: dark)" srcset="assets/readme/hero-en-dark.png">
      <img src="assets/readme/hero-en-light.png" width="752" alt="Watch the Tacit film. The 15:23 interview on the Mac timeline reads “I need captions that keep up. In the transcript, get the names right.”">
    </picture>
  </a>
</p>

## Why Tacit

In the film, the team behind a fictional meeting app called Echo is choosing a model for live captions. The test results are in Claude Code. The user interview is on a phone.

Search Tacit for **captions** to find both records.

> **09:36 · Claude Code · Test notes**<br>
> The smaller model’s captions appeared two seconds sooner. The larger model got more names right.
>
> **15:23 · Phone recording · Guest**<br>
> I need captions that keep up. In the transcript, get the names right.

Open either record to read the surrounding conversation. On Mac and Windows, Tacit can record sessions from tools including Claude Code and Codex. WeChat capture is off by default and covers the open chat when enabled.

## Get started

| Device | Install and try it |
| --- | --- |
| [Download for Mac](https://tacit.jinso.top/en/download/#download-mac) · Apple silicon, macOS 14+ | Open the DMG, drag Tacit to Applications, launch it and click **Start recording**. Grant permissions for the sources you want. If macOS blocks the app, follow the [Mac guide](docs/trial-guide.md). |
| [Download for Windows](https://tacit.jinso.top/en/download/#download-windows) · x64, Windows 10 or 11 | Run the installer and open Tacit from Start. If SmartScreen prompts you, see the [Windows guide](docs/windows.md). |
| [Download for Android](https://tacit.jinso.top/en/download/#download-android) · arm64, Android 9+ | Install the APK, enable recording, download the speech models and confirm your voice. [Record and transcribe on your phone](docs/android-and-sync.md#use-android-on-its-own) without a computer. |

On Mac, select an activity on today’s timeline to read the original. If it’s empty, press **⌘N**, write a note, save it and open it. [Pair your phone](docs/android-and-sync.md#pair-your-phone) for a shared timeline.

[Download mirrors](https://tacit.jinso.top/en/download/) · [Updates and changelog](docs/changelog.md#how-to-update) · [FAQ](docs/faq.md) · [Troubleshooting](docs/troubleshooting.md)

## Ask an AI assistant to check your records

Connect an MCP-compatible tool in **Settings › AI** on Mac or Windows. In the film, a new chat starts with a single question.

> Which model should we use for live captions?

After looking up the two records above, the agent makes a recommendation.

> Use the smaller model for live captions. Afterward, let the larger model check names.

The agent decides whether to query Tacit. Check its read history in **Settings › Privacy**. When you ask, a tool can add records, finish tasks, or rename projects. It cannot rewrite or delete what was recorded. [Connection guide](docs/ai-tools-and-models.md)

## Where your records go

- Records and audio are encrypted on your devices. On new Mac and Windows installations with a local hub, screen activity saves encrypted screenshots of the active window for 30 days by default. Sending images to the selected model requires separate consent. Tacit masks recognized secrets before saving, but it can miss some.
- Transcription runs on your device by default. Cloud transcription sends speech clips to your provider. Cloud summaries send relevant text. Retrieved records enter the assistant’s conversation. Model providers may charge for usage.
- Sync is end-to-end encrypted. Official Tacit Sync starts after the first pairing and relays encrypted messages only. You can self-host it or turn it off. Tacit collects no telemetry. Update checks send no device information, though the hosting provider sees the request’s IP address.

[Data and privacy](docs/privacy-and-data.md) · [Self-hosting](docs/server-deployment.md) · [Windows guide](docs/windows.md)

## Development

| Directory | Contents |
| --- | --- |
| [`collector/`](collector/) | Mac app in Swift and SwiftUI: capture, recording, on-device transcription, and widgets |
| [`android/`](android/README.md) | Android app in Kotlin: recording, transcription, encrypted sync, and the timeline |
| [`hub/`](hub/README.md) | Background service in Bun: encrypted database, summaries, and MCP |
| [`relay/`](relay/README.md) | Relay mailbox for Cloudflare Workers or Docker |
| [`site/`](site/README.md) | The [website](https://tacit.jinso.top/en/), static with no dependencies |
| [`windows/`](windows/) | Windows app in Tauri |
| `packages/`, `plugins/`, `schema/` | Shared record types, built-in sources, and cross-platform fixtures |

On an Apple silicon Mac, install [Bun](https://bun.sh) and the Xcode command-line tools first. The installer replaces the local app and restarts its services.

```sh
git clone https://github.com/JinSooo/tacit.git
cd tacit
./install.sh
```

Pull the new version and rerun `./install.sh` to upgrade. See [Install from source](docs/installation.md#install-from-source) for details. Run the shared checks with `bun run verify`. Repository rules are in [AGENTS.md](AGENTS.md).

## License

Tacit is open source under the [GNU AGPL-3.0 license](LICENSE). Individuals and companies can use, modify, and self-host it for free. If you distribute a modified version, or let others use it over a network, you must make your modified source code available under the same license. For use without these terms, contact the author for a separate license. Versions released before this change remain under the license they were released with (FSL-1.1-MIT or MIT). As an additional permission under section 7 of the AGPL-3.0, you may combine and distribute Tacit with the Qualcomm QNN runtime libraries (Qualcomm AI Engine Direct) without providing their source code under the AGPL-3.0. Third-party dependencies, fonts, and downloaded models have their own licenses. See the [bundled Phosphor license](collector/Resources/Phosphor/LICENSE).
