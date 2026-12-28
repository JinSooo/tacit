English | [简体中文](zh/trial-guide.md)

# Get started on Mac

Save a note and find it again. Using another device? See [Windows](windows.md), [Android](android-and-sync.md#use-android-on-its-own) or [pairing](android-and-sync.md#pair-your-phone).

## Install on Mac

You need Apple silicon and macOS 14 or later. System audio in meetings requires macOS 14.2 or later.

> [!IMPORTANT]
> **Moving to a new Mac?** Choose **Restore from backup…** before recording or pairing. [Prepare your backup and keys](privacy-and-data.md#daily-backups-and-moving-to-a-new-computer)

1. [Download the Mac DMG](https://tacit.jinso.top/en/download/#download-mac). If GitHub is slow, use the ModelScope mirror on the same page. Open the DMG and drag Tacit to Applications.

   <img src="../site/src/assets/product/mac-install-dmg.png" width="480" alt="The Tacit installer window: drag the Tacit icon onto the Applications folder">

2. Open Tacit in Applications. The app is self-signed and hasn’t been notarized by Apple. If macOS can’t verify the developer, check where you downloaded the file and verify it as described below. Once you’re sure, click **Done**, find Tacit in **System Settings › Privacy & Security** and click **Open Anyway**.
3. Choose **Restore from backup…** for existing records. For a fresh start, [review the defaults](#before-you-start-recording) and get consent before choosing **Start recording**. Recording is on by default. A local hub keeps encrypted screenshots for 30 days and may use your existing AI sign-in for summaries.
4. Open the **Setup checklist** at the top of the timeline. If setup failed, check the reason and click **Prepare again**. Click **Grant permission…** for each source you want. Accessibility identifies the active window. The microphone records audio. Safari history may require Full Disk Access.

To check the download, type `shasum -a 256 ` in Terminal, include a trailing space, then drag the DMG into the window and press Return. Compare every digit with the `.dmg.sha256` file for the same version in [Mac releases](https://github.com/JinSooo/tacit/releases?q=mac-v). If they differ, don’t open the file. You can also [install from source](installation.md#install-from-source).

![Mac Timeline with the Setup checklist open and buttons beside Accessibility and Microphone](../site/src/assets/product/mac-setup-en-light.png)

### Open your first record

1. Open today’s **Timeline**, press **⌘N**, type “Try live captions on Friday” and click **Save**.
2. Open **Search**, enter **captions** and select the result to read your note.
3. Return to the timeline. Open another activity to see a recording or an AI conversation in context. Recording, search and playback work without a summary model.

Closing the main window leaves Tacit recording in the menu bar. Open Tacit from Applications to bring the window back.

## Before you start recording

- **Recording.** Tacit downloads about 280 MB of speech models the first time you record. Transcription runs locally by default. Confirm your voice to start automatic transcription of eligible everyday conversations. Supported meetings can be transcribed as soon as Tacit recognizes them. macOS 14.0 and 14.1 capture the microphone only. Turn recording off in **Settings › Sources › Recording**. [Transcription rules and music filtering](sources-and-recording.md)
- **Summaries.** A new installation tries Claude Code by default and selects Codex if only Codex is installed. An existing sign-in can send relevant text to your provider and use your quota even if you haven’t connected an MCP client. API providers may bill for calls. Set a daily limit under **Settings › AI › Schedule and usage**.
- **Screen and privacy.** Your records are encrypted on your Mac. Screen text is searchable for 48 hours. Screenshots have a separate retention period. Online image descriptions require separate consent and send images even if you turn off screenshot storage. [What can leave your device](privacy-and-data.md)
- **Update available** appears at the top of the Timeline when a new version is ready. Click Update to install it and reopen Tacit. If you have an older version, see [when to use the DMG and grant permissions again](changelog.md#how-to-update).

## What to set up next

- **Summaries.** Check the current service in **Settings › AI › AI processing**. In the setup checklist, choose **Model settings…** to select a model, or **Test connection** when available. The test button is hidden while Tacit waits for your first summary. [Set up summary models](ai-tools-and-models.md#configuring-summary-models)
- **Connect an AI tool.** Go to **Settings › AI** and [connect a tool to look up records](ai-tools-and-models.md#connecting-ai-tools-mcp). Recording and reading your own history already work on their own.
- **Back up your records.** Open **Settings › General › Automatic backup**. See [how to keep a backup and its key](privacy-and-data.md#daily-backups-and-moving-to-a-new-computer).
- **Connect your phone.** [Pair your devices](android-and-sync.md#pair-your-phone) to read the shared timeline.

## Appearance

On Mac, open **Settings › General** to pick a language from the menu and choose Follow system, Light, or Dark. Use the **View** menu to resize text on reading pages. On a phone, choose Follow system, Light, or Dark under **Settings › Appearance**. Each device remembers its own choices.

## If something goes wrong

Tacit uses the macOS HTTP/HTTPS system proxy. For PAC proxy settings, see [system proxy support](ai-tools-and-models.md#system-proxy-support).

If summaries fail, open **Settings › AI › AI processing**, select the service and click **View reason** to investigate on your Mac. Review the diagnostic preview and leave out personal details and credentials before sharing.

1. Open **Settings › Data & Maintenance › Diagnostics**, click **Preview and copy…**, review the contents, and click **Copy**. Diagnostics include versions, component status, and error categories. They exclude record contents.
2. Include only the details you reviewed when [filing a GitHub issue](https://github.com/JinSooo/tacit/issues/new?template=bug_report.md). Give the steps and the approximate time. The issue will be public.

Keep your data folder, key backup, and screenshots with private content to yourself. See the [FAQ](faq.md) for product questions and [Troubleshooting](troubleshooting.md) for common issues.

## Uninstall

Run this in Terminal. The script asks whether to delete your data as well.

```sh
sh /Applications/Tacit.app/Contents/Resources/uninstall.sh
```
