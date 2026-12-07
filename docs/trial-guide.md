English | [简体中文](zh/trial-guide.md)

# Get started with Tacit

## Choose the device you have

- **Mac only.** [Install Tacit and open your first record](#install-on-mac).
- **Android only.** [Record and read your first transcript on your phone](android-and-sync.md#use-android-on-its-own).
- **Mac and Android.** [Pair your devices to share one timeline](android-and-sync.md#pair-your-phone) after you have recorded on each.

Using Windows? See [Tacit for Windows](windows.md).

## What Tacit does

Tacit records your AI sessions, conversations, and which apps are active. You can read your original records in the Timeline. A summary model can add descriptions and a Day overview, and you can separately connect an AI tool to look things up for you.

## Install on Mac

You'll need an Apple silicon Mac running macOS 14 or later.

1. [Download the Mac DMG](https://tacit.jinso.top/en/download/#download-mac). Open it and drag Tacit to Applications.

   <img src="../site/src/assets/product/mac-install-dmg.png" width="480" alt="The Tacit installer window: drag the Tacit icon onto the Applications folder">

2. Double-click Tacit in Applications. If macOS says it can't verify the developer, click **Done**. Open **System Settings › Privacy & Security**, find Tacit, click **Open Anyway**, and follow the system prompt.
3. Click **Start recording**. If you're moving from another computer, you can choose **Restore from backup…** first. The **Setup checklist** opens at the top of the Timeline. Wait while Tacit prepares. If preparation fails, the checklist shows the reason and a **Prepare again** button.
4. In the checklist, click **Grant permission…** for the sources you want to use. Accessibility lets Tacit see which window is active. Microphone access lets it record conversations. If you choose to record Safari history, macOS may also ask for Full Disk Access. Tell people before recording an in-person conversation.

![Mac Timeline with the Setup checklist open and buttons beside Accessibility and Microphone](../site/src/assets/product/mac-setup-en-light.png)

*Real interface with sample data showing where to grant permissions.*

### Open your first record

On today's **Timeline**, look for a recorded activity and click it to read the original. To try this immediately, press **⌘N**, enter a note such as “Print a test copy of the booklet”, and click **Save**. Open the new activity to read your note. You can do this while the summary model is still being set up.

Closing the main window leaves Tacit recording in the menu bar. Open Tacit from Applications to bring the window back.

## After your first record (optional)

- **Summarize your records.** In the **Setup checklist**, use **Test connection** if a summary model is already configured, or **Model settings…** to choose one. See [summary model setup](ai-tools-and-models.md#configuring-summary-models) for details.
- **Connect an AI tool.** Go to **Settings › AI** and [connect a tool to look up records](ai-tools-and-models.md#connecting-ai-tools-mcp). Recording and reading your own history already work on their own.
- **Back up your records.** Open **Settings › General › Automatic backup**. See [how to keep a backup and its key](privacy-and-data.md#daily-backups-and-moving-to-a-new-computer).
- **Connect your phone.** [Pair your devices](android-and-sync.md#pair-your-phone) to read the shared timeline.

## Appearance

On Mac, open **Settings › General › Appearance** (on Windows, **Settings › General**) to choose System, Light, or Dark and an accent color. On a phone, open **Settings › Advanced › Appearance**. Each device remembers its own choices.

## Before you start recording

- **Recording is on by default.** It downloads the basic speech models (about 280 MB) on first use. Tacit transcribes recordings that contain your voice and can transcribe others during meetings. Outside meetings on Mac, the music filter skips microphone clips classified as music or singing, including your own singing along. Tell people before recording in-person conversations. You can turn it off under **Settings › Sources › Recording**.
- **Summaries use your model allowance.** Calls through Claude Code count toward your Claude usage. An API provider bills API calls. Set a daily usage limit under **Settings › Advanced › Summaries**.
- **Records are encrypted on your Mac.** Tacit sends the text needed for summaries to the model service you choose.
- **Update available** appears at the top of the Timeline when a new version is ready. Click Update to install it and reopen Tacit. If you have an older version, see [when to use the DMG and grant permissions again](installation.md#mac).

## If something goes wrong

Tacit uses the macOS HTTP/HTTPS system proxy. For PAC proxy settings, see [system proxy support](ai-tools-and-models.md#system-proxy-support).

If summaries fail, first check **View reason** under **Settings › AI › Summary model** (shown only on this Mac), and send that text along with your diagnostics.

1. Open **Settings › Advanced › Diagnostics**, click **Preview and copy…**, review the contents, and click **Copy**. Diagnostics include versions, component status, and error categories. They exclude record contents.
2. Send the diagnostics to the person who invited you to try Tacit, or file a [GitHub issue](https://github.com/JinSooo/tacit/issues). Include what you saw and roughly when it happened.

Keep your data folder, key backup, and screenshots with private content to yourself. See the [Product FAQ](faq.md) for product questions and [Troubleshooting](troubleshooting.md) for common issues.

## Uninstall

Run this in Terminal. The script asks whether to delete your data as well.

```sh
sh /Applications/Tacit.app/Contents/Resources/uninstall.sh
```
