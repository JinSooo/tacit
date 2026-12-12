English | [简体中文](zh/windows.md)

# Tacit for Windows

Windows development is on hold. These instructions cover existing Windows releases. New work focuses on Mac and Android.

Tacit records activity on this PC. Open the Timeline to see what you did or use Search to find an original record. You can also let local AI tools look up your records.

## Install and open Tacit

You need Windows 10 or 11 (x64) and the Microsoft Edge WebView2 Runtime. The installer includes the Background service and its runtime.

1. Download `Tacit-<version>-setup.exe` from the Windows release on [GitHub Releases](https://github.com/JinSooo/tacit/releases). The installer runs for your Windows account without administrator rights.
2. Run the installer. It has no Windows code signature, so SmartScreen may block it. Check that the file came from the Tacit release, then choose **More info › Run anyway** if prompted.
3. Open Tacit from Start. The Timeline opens while Tacit creates its data folder, prepares the encrypted database, and starts the local Background service. The **Setup checklist** takes you directly to the model or AI tool that needs attention. If the selected local CLI is missing, the checklist names it and explains how to install and sign in or choose an API provider. A model connection error includes the next step.

Closing the window leaves Tacit running in the notification area. Use the tray icon to reopen Tacit, pause recording, or quit. **Settings › General › Start at sign-in** is on by default and applies to your Windows account only. When Tacit starts at sign-in, it stays in the notification area until you open the window.

## Share a timeline with other devices

Windows uses its own Background service by default. You can connect this PC to a timeline hosted on a Mac, another Windows PC, or a server with an Admin invitation.

1. On the computer that hosts the timeline, open **Devices** in Tacit settings and generate an Admin invitation for another computer. For a Docker server, generate the invitation on the server. The link is single-use and expires after five minutes. [Server deployment guide](server-deployment.md)
2. On the Windows PC you want to connect, open **Settings › Devices & connections › Connect to a remote service**. Paste the link and select **Check connection**. If the check cannot reach the host and both devices use the same Tailscale network, enter the host’s Tailscale IP and device port under **Direct address** (for example, `http://100.101.102.103:47824`) and select **Retry**.
3. Check the backend name and select **Continue**. Review how many records will be uploaded and which devices will need to pair again, then select **Switch backend**. Existing Private records stay on this PC.

If the remote service is too old to confirm which records you excluded from summaries, history import pauses. The same check runs when you switch back to a PC whose history you imported. Update the remote service first, then retry.

To use **this PC’s timeline on Android**, go to **Settings › Devices & connections › Devices › Add device** on Windows and choose **Phone**. On Android, open **Settings › Connect to a computer** and scan the QR code shown on the PC. [Android pairing and sync](android-and-sync.md)

## Choose what Tacit records

Open **Settings › Sources** to see the status of each source and turn it on or off.

| Source | Default | What it does |
| --- | --- | --- |
| AI sessions | On | Reads local session logs from supported tools such as Claude Code and Codex. See **Supported tools** in the source details. |
| Browser | On | Reads local browsing history from Chrome, Edge, Brave, and Firefox. |
| Active apps and windows | On | Records the foreground app, window title, and time spent. It also reads visible text when Windows accessibility can provide it. You can search that text, and Tacit leaves it out of summaries. |
| Screen text | On | Uses Windows text recognition on a screenshot of the active window when accessibility provides too little text and Tacit can safely take a screenshot. Tacit also downloads a local recognition model (`PP-OCRv6_small`) in the background to re-read lines containing Latin letters; before it is ready, Tacit uses Windows text recognition alone. It requires **Active apps and windows**. Turning off **Screen text** still allows accessibility-based reading. |
| Recording | On | Captures speech from the microphone and system sound. Tacit downloads the speech models on first use. Check the recording source if Windows blocks desktop apps from using the microphone. |

## Screen and recording privacy

Tacit keeps screenshots in memory and discards them after recognition. It skips password fields and avoids screenshot recognition in windows that contain them. Private browsing windows are excluded. For recognized remote desktop and virtual machine windows, Tacit keeps the app name, window title, and time spent.

Tacit transcribes on this PC once you've confirmed your voice. When the Timeline asks **Is this your voice?**, play the sample and confirm if it is yours. After that, Tacit generally transcribes a conversation only if it recognizes your voice. A supported meeting app actively using the microphone is an exception. Outside meetings, system sound helps remove echoes and is left out of the transcript.

Original audio stays encrypted on this PC. The Background service receives transcripts and voiceprints, plus short listening samples for voice confirmation. You can set how long to keep original audio under **Settings › Sources › Recording**. Clearing original audio keeps existing transcripts.

## Record WeChat conversations

Open **Settings › Sources › Add data source**, select **WeChat conversations**, and choose **Add and turn on**. Adding it enables capture right away and adds **WeChat conversations** to your Sources list. If you turn it off later, it stays in the list so you can turn it back on. Existing installs that already had WeChat enabled stay active after upgrading and keep their existing record source identifier.

Once enabled, open a chat in the foreground WeChat window. Tacit records visible messages from the open chat. Each message becomes a separate record. You can scroll back to bring earlier messages into view.

Chats you haven’t opened, the conversation list and its previews, unsent text, and media or file preview windows are excluded. Tacit uses Windows text recognition and discards the screenshot after use. If Windows cannot tell Tacit where the input box starts, Tacit skips that read. The WeChat source shows the last read and any read error.

## Connect an AI tool

1. Open **Settings › AI tools** and select **Connect** next to Claude Code, Codex, or Claude Desktop. If the tool isn't listed as installed, install it and return to Tacit.
2. Open a new session in the tool. For Claude Desktop, quit it completely and reopen it. Try asking “What did I work on this morning?” The tool can use the `tacit` MCP connection to search your records and look up project progress.

For another MCP-compatible client, copy the **MCP configuration** under **Other AI tools** and add it to that client's settings. Keep Tacit running while the tool uses MCP. With a remote Background service, Claude Code and Codex need a direct connection over the local network or Tailscale. This connection is separate from session capture and from the model that writes your summaries.

## Update Tacit

Tacit checks for a new version daily while it runs. You can also use **Settings › General › Check for updates**. When **Update available** appears on the Timeline, choose **Update** or **Skip this version**. If you update, Tacit downloads the installer, verifies its update signature, installs it, and reopens. Tacit keeps your records and settings.

## Find your data or uninstall

Tacit keeps records, settings, and local audio under `%LOCALAPPDATA%\tacit-data`. Paste that path into the File Explorer address bar to open the folder. On first launch after upgrading, Tacit moves an existing `%LOCALAPPDATA%\record-anything` folder here if the new data folder does not exist yet.

To uninstall, find Tacit in the Windows list of installed apps and select **Uninstall**. This removes the program, its bundled runtime, and its sign-in entry. The data folder stays on your PC.

## Add a local file plugin

In **Settings › Sources › Add data source**, select **Choose plugin folder…**. Review the manifest and select the files or folders to allow. A new plugin starts disabled. Turn it on and click **Run** for the first import. Choose a path on a local drive. Each enabled plugin counts as a source in addition to the built-in sources. [Examples and supported APIs](plugins.md)

## Known limitations

- Windows file plugins use a restricted JavaScript/TypeScript API. Plugins that depend on the full Node.js or Bun runtime need adapting.
- To recognize Chinese from screenshots, install Windows' Simplified Chinese text-recognition language pack. In Tacit, use **Settings › Sources › Screen text › Open language settings**. The recognizer falls back to English when that language is available.
- Recording has had limited testing on physical devices. If you hit a problem, report your Tacit version, when it happened, and the status shown under **Settings › Sources › Recording**.
- Incoming and outgoing bubbles in direct chats were verified on WeChat 4.2.1.10 at 150% DPI scaling. Group-chat nickname positions have yet to be verified on a Windows machine. While the local OCR recognition model (`PP-OCRv6_small`, downloaded automatically under `%LOCALAPPDATA%\tacit-data\models\ocr`) is not yet available, Windows' Simplified Chinese text recognizer can misread or split English words inside green outgoing bubbles.
