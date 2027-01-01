English | [简体中文](zh/windows.md)

# Get started on Windows

## Install and open Tacit

Builds from the current source use [NSH](https://github.com/longbridge/nsh/blob/v0.12.0/website/docs/windows.md#requirements) and require Windows 10 version 1809 or later, or Windows 11 (x64). Published installers through Tacit 1.1.0 use the Microsoft Edge WebView2 Runtime.

The NSH build uses the existing Tacit data directory. It stores interface preferences separately from WebView2. The first time you switch, appearance, text size and sidebar preferences start at their defaults. You may see tips and backup reminders again.

> [!IMPORTANT]
> **Moving to a new PC?** Choose **Restore from backup…** before recording or pairing. [Prepare your backup and keys](privacy-and-data.md#daily-backups-and-moving-to-a-new-computer)

1. [Download the Windows installer](https://tacit.jinso.top/en/download/#download-windows).
2. The installer has no Windows code signature. Verify its source and compare it with the same version on [GitHub Releases](https://github.com/JinSooo/tacit/releases?q=windows-v). In PowerShell, type `Get-FileHash -Algorithm SHA256 ` followed by a space, drag the installer into the window, then press Enter. Compare the result with the published SHA-256. If they differ, don’t run the installer. If SmartScreen warns you, choose **More info › Run anyway** only after verifying the file and its source.
3. Open Tacit from Start if it didn’t open automatically. If you already have records here, you’ll see your timeline. On a new computer, choose **Restore from backup…** to bring your records over.
4. Starting fresh? Get consent before recording others. **Start recording** turns on recording by default. Tacit downloads about 280 MB of speech models and starts once they’re ready and you grant microphone access.

With a local hub, screen capture keeps encrypted images of the active window for 30 days by default. Automatic summaries may use your Claude Code or Codex sign-in, sending text to the provider and using your quota. [Review data and privacy](privacy-and-data.md)

**Try a search.** Press **Ctrl+N** on the timeline, save a note saying “Try live captions on Friday”, then search for **captions** and open the result.

Closing the main window leaves Tacit recording in the notification area. Change this account’s sign-in behavior under **Settings › General › Start at sign-in**. It is on by default.

When records come from more than one device, use the device filter above the timeline to select a name from **Settings › Devices**. To change the reading size, right-click an empty area of the title bar or the sidebar button. You can also press **Ctrl++**, **Ctrl+−** or **Ctrl+0** to enlarge, reduce or reset the text.

## What Tacit records

Open **Settings › Sources** to choose what Tacit records. You can record conversations, supported AI sessions, active apps, and visits in Chrome, Edge, Brave, and Firefox. **Screen and web** includes screen text for search. Text recognition processes images in memory. A new installation using the local background service also saves selected window screenshots in encrypted storage for 30 days by default. Upgrades keep your choice or ask if you have not made one. If you enable online descriptions, window images go to the selected model even when saving is off. [Privacy and data](privacy-and-data.md) · [Sources and recording](sources-and-recording.md)

Check microphone access and transcription under **Settings › Sources › Recording**. When the Timeline asks **Is this your voice?**, listen to the sample and confirm if it is yours. Use **Settings › Privacy › Keep original audio** to choose how long original recordings stay on this computer.

Read activities and their original records in **Timeline**, find a phrase in **Search**, or open a project to see its progress. [Timeline, search, and projects](timeline-and-projects.md)

## Open the tray panel

Left-click the Tacit icon in the Windows notification area. The panel shows recording status, **Current activity**, the past hour, recent activities, and anything waiting for confirmation. Use **Pause** to pause recording or **Open Tacit** to return to the main window. Click elsewhere or press Esc to close the panel. Its contents are withdrawn when you lock Windows.

Right-click the icon for the menu, including microphone selection and quitting Tacit.

## Use Tacit on several devices

- **Phone.** On the computer, open **Settings › Devices › Add device** and choose **Phone**. If you see **Allow connections**, click it and approve the Windows administrator prompt to allow connections from the local subnet. Once the QR code appears, [review what pairing shares](android-and-sync.md#pair-your-phone). On Android, open **Settings › Connect to a computer** and scan the code, or paste the invitation link and tap **Connect**.
- **Another computer.** On the computer with the timeline you want to use, open **Settings › Devices › Add device** and generate a computer invite. On the computer joining it, open **Settings › Devices › Use invite link**, paste the link, and follow the prompts. Review what will move before confirming. The same entry also accepts an administrator invite from a server. [Connecting to a standalone server](android-and-sync.md#connecting-a-computer-to-a-standalone-server)

An administrator can rename a computer or phone in **Settings › Devices**. Choose **… › Rename** next to the device. Both computers see the new name when they connect to the same hub. The system name, pairing and ownership of earlier records stay the same.

If Tacit says **This computer’s pairing is no longer valid**, click **Open Background service**. On the computer that holds your timeline, create a new computer invite. On Windows, click **Pair again**, paste the link and click **Check connection**. Confirm the service name before you click **Pair again**. Tacit will resume sending pending records.

If the other computer is asleep or the network is down, wake the computer or restore the connection. You can keep the existing pairing.

## Connect AI tools and use the tacit command

Open **Settings › AI**, choose a tool under **Query records with AI tools**, and connect it. Under **Other AI tools**, you can open TRAE China or VS Code with the configuration filled in, or copy the configuration for another MCP client. Reopen the tool or start a new session as prompted. [AI tools and models](ai-tools-and-models.md)

The app includes `bin\tacit.exe` in its installation folder. A connected AI tool that can run terminal commands can use it when you ask it to open a record or pause recording. Tacit uses the full path when the short name is unavailable. Keep Tacit running for commands that act on the window or recording. [What AI tools can do](ai-tools-and-models.md#acting-for-you-in-tacit)

## Record WeChat conversations

To record the open chat, go to **Settings › Sources › Source plugins** and click **Add and enable** next to **WeChat conversations**. Tacit reads the conversation that is open in WeChat, also while you use other apps. [What gets recorded](sources-and-recording.md#wechat-conversations-mac--windows-optional)

You can also open a merge-forwarded chat `.zip` from File Explorer using **Open with › Tacit**, or drop the file onto the main window. Review the chat and follow the import prompts. This works with automatic WeChat recording turned off. [How forwarded chats are imported](sources-and-recording.md#save-wechat-chats-you-forward-to-tacit)

## Update, find your data, or uninstall

If you use 0.4.0 or 0.4.1, **back up your data and keys before upgrading**. Save any older screen text you need. Back up original recordings separately. After backing up, open **Settings › General**, click **Check for updates** and install over your existing copy.

Since 0.5.3, Tacit clears screen text from your library and search index 48 hours after each activity ends. This also applies to existing records. The app name, title, URL and duration stay. This rule does not affect notes or transcripts. Avoid downgrading because older versions may be unable to read keys saved by 0.5.3 or later.

If you keep recordings, [make a new key backup that includes the audio key](privacy-and-data.md#restore-original-recordings-on-another-windows-computer) after upgrading. The old master key alone cannot unlock recordings on a different computer.

Tacit updates the AI tool connections it set up. If you copied an MCP configuration into another tool by hand, copy it again from **Settings › AI › Other AI tools** and reopen that tool. The command used to start the connection changed.

Open **Settings › Data & Maintenance › Data folder** and click **Show in File Explorer**. The default folder is `%LOCALAPPDATA%\tacit-data`.

To remove Tacit, find it in the Windows list of installed apps and choose **Uninstall**. Your data folder stays on the computer. A firewall rule you approved for device connections may also remain.

## What differs from the Mac

- Windows uses the tray panel in place of desktop widgets. Use File Explorer or drag and drop to hand Tacit a forwarded WeChat chat.
- Screen text recognition from screenshots is on by default. In **Search**, you can filter by project. Clear the project filter before using **Ask**.
- The **Automatic (default)** microphone follows the Windows default unless it is a Bluetooth headset and another microphone is available. If your selected microphone disconnects, Tacit goes back to **Automatic (default)**.
- Tacit detects calls from Windows audio sessions, or from microphone use if it can’t read those sessions. If Windows can’t isolate the meeting app’s sound, Tacit keeps the default output during the meeting so the other people’s speech is included.
- When you copy a key or invite link from Tacit, Windows keeps it out of clipboard history and clipboard sync.
- The Windows installer registers `tacit://` links for your account. You can open a day, record, task or project from a browser. These links can only display content. Test builds named TacitE2E leave the registration unchanged.

## Known limits

- To read Chinese from screenshots, install Windows’ Simplified Chinese text-recognition language pack. In Tacit, open **Settings › Sources › Screen and web › Screen text** and click **Open language settings** when offered.
- Finer on-device transcription options appear only in builds that include the library they need.
- Direct handoff from WeChat for Windows to another app and the placement of group-chat nicknames have yet to be verified on a Windows computer. Use the forwarded `.zip` steps above.
