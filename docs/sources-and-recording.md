English | [简体中文](zh/sources-and-recording.md)

# Sources & recording

Check the supported AI tools and transcription conditions below. If a source is missing, [check its status and permissions](troubleshooting.md#records-or-a-source-are-missing).

Tacit collects from multiple built-in sources on Mac, Windows, and Android. Each source can be enabled or disabled independently under **Settings › Sources** (Screen activity, Screen text, and Browser are grouped under **Screen and web**)—when a source is off, Tacit does not read it or request its permissions.

## Source roles

Tacit weighs sources by how closely they reflect your own intent:

| Group | Sources | Role in Tacit |
| --- | --- | --- |
| **Conversations** (primary) | AI sessions, WeChat conversations, Recording, Phone recording, Manual notes | Drive your Timeline, Day overview, tasks, and project progress. |
| **Computer activity** (time skeleton) | Screen (active app & window title), Screen text, Browser | Provide time context and searchable text. They can attach to an existing task, but never start a new task or fill the Simple timeline on their own. |

For apps that already have dedicated sources (Claude Code, Codex, WeChat), screen capture records only the app name, window title, and duration—never duplicate screen text.

## AI sessions

On Mac and Windows, go to **Settings › Sources** and search for a product or a use such as “meeting”. **AI sessions** lists all 16 supported tools, including those you haven’t installed. Each tool is on by default and has its own switch. The main switch preserves your choices.

When recording is on, Tacit checks for local conversations about every five minutes. The first scan covers the previous seven days by default. If a conversation is still in progress, Tacit may wait before saving it.

Turning off a tool keeps existing records. When you turn it back on, Tacit can finish saving earlier messages. It skips messages from periods when recording was paused or that individual tool was off, even during a manual reimport.

### Find a missing WorkBuddy conversation

1. In **Sources**, type **WorkBuddy** and open the result. This opens the tool’s settings without starting an import. **Status** describes the local scan. The time under **Find saved conversations** shows when the background service last saved a WorkBuddy record from this computer, when available. Search results use the time of the conversation itself.
2. Choose **Find saved conversations**, even if recording is off. The search is already filtered to WorkBuddy. Try a phrase from your prompt or a reply, or narrow the date. Open a result to check the original words. Tacit shows the time of each turn when it can verify the timestamps.
3. If a task is missing, look it up by title in the WorkBuddy sidebar and check that its conversation still opens. With recording and both switches on, choose **Import** under **Import the last 7 days**. This reads only local WorkBuddy sessions and respects recording pauses. You don’t need to export your account or select a file.

The result counts saved records. A record can include several messages, and one task can span multiple records. Rerunning the import skips recognized duplicates. If only part of the import succeeded, check the saved records before you retry. Tacit can’t recover text that the tool no longer keeps locally.

### Supported tools

Mac and Windows can read the local sessions listed below.

| Tool | Source ID | Notes |
| --- | --- | --- |
| **Claude Code** | `claude_code.session` | Local session logs |
| **Codex** | `codex.session` | Local session logs |
| **Antigravity** | `antigravity.session` | Standalone local sessions (externally managed directories such as T3-managed Antigravity are skipped) |
| **T3 Code** | `t3_code.session` | Claude Code and Codex use their own switches. This switch covers top-level sessions with other providers. |
| **OpenCode** | `opencode.session` | Local session logs |
| **CodeBuddy** | `codebuddy.session` | Local CodeBuddy Code logs. Coverage of IDE integrations is unverified. |
| **WorkBuddy** | `workbuddy.session` | Default Mac location is `~/.workbuddy/projects/` |
| **Copilot CLI** | `copilot_cli.session` | Local session logs |
| **Droid** | `droid.session` | Local session logs |
| **Qwen Code** | `qwen_code.session` | Local session logs |
| **Gemini CLI** | `gemini_cli.session` | Local session logs |
| **千问办公 (QwenWork)** | `qwenwork.session` | Local desktop sessions, separate from Qwen Code |
| **豆包工作 (Doubao Work)** | `doubaowork.session` | Only dated messages in the local conversation cache. Some versions cache titles only. |
| **TRAE** | `trae.session` | Local chat history with readable message text. Encrypted agent sessions are unavailable. |
| **Cursor** | `cursor.session` | Dated messages on the active conversation branch |
| **VS Code Copilot Chat** | `vscode_copilot.session` | Local Copilot chats in workspaces and empty windows, separate from Copilot CLI |

> [!NOTE]
> Tacit only saves messages with a known speaker and time. **No readable local transcript** means the app may keep only a title, an encrypted database or a partial local cache. Tacit leaves encrypted chats alone. Recording a session is independent of letting an [AI tool query your history](ai-tools-and-models.md).

How session capture works:

- For Claude Code and Codex, Tacit keeps your input and the assistant's final replies. It skips marked progress messages, including Claude Code's text before a tool call, and conversations within marked subtasks. If a turn ends early, its progress messages stay excluded. Older logs without these markers are read as before, and existing Timeline records are kept.
- Starting with Tacit 0.21.0 on Mac, when Claude Code or Codex marks a reply as final, Tacit saves the exchange through that reply on the next scan. A new question stays in the next batch. Otherwise, Tacit still waits for 3 quiet minutes or until the oldest pending message has waited 15 minutes.
- On Mac, Tacit 0.21.0 skips sessions Codex marks as automated approval reviews, including pending messages from before the upgrade. Saved originals stay in your history. Regular conversations about approvals are still recorded.
- Presence duration counts active turns with real user input (capped at 30 minutes per input). Automated continuation runs, scheduled tasks, compaction summaries, and evaluation sessions are counted as 0 duration and excluded from the Simple timeline while remaining searchable.
- **Last scan** shows the result of the latest scan. **Last recorded** shows the last time this computer saved a session. A format change or an inaccessible database can interrupt reading even after a recent save. If you see a read warning, choose **Run** under **Settings › Sources › AI sessions**. If the format warning persists, check the versions of Tacit and the AI tool.
- If an app stays in the foreground without a matching conversation, Tacit may ask you to check it. This relies on screen activity and a distinct app identity. Reading an old chat can trigger the notice. It does not cover every terminal tool. For Cursor, TRAE and VS Code, editing time alone never triggers the notice.
- Earlier versions could miss numeric timestamps in WorkBuddy and CodeBuddy or skip some Copilot CLI prompts. After an upgrade, a regular scan tries to recover missed messages from the last seven days if the logs still exist. For older sessions, open **Settings › Sources › Import and summarize history**. Importing all available history also imports browser history.

## Recording & local transcription

Mac, Windows and Android record audio on the device. Transcription runs locally by default.

> [!IMPORTANT]
> Recording is enabled by default on Mac and Windows. Follow applicable local laws and inform participants before recording in-person conversations or meetings. You can turn it off anytime in **Settings › Sources › Recording**.

### Confirming your voice

To identify speakers, Tacit asks you to confirm **your own voice** just once. When Tacit detects a recurring voice, listen to the short sample and tell it whether the voice is yours. On Android, the home screen asks after it detects about 45 seconds of speech from the same voice.

- Before confirmation, ordinary recordings stay encrypted on your device within the retention period. Once confirmed, Tacit transcribes retained audio that meets the requirements below. Newly recorded, confirmed Android calls and meetings and supported Mac meetings can be transcribed before you confirm your voice. On Mac, the transcript can also show a temporary speaker label. When a meeting has remote speech and just one person speaks into your mic for at least 20 seconds after echoes are removed, the transcript view temporarily labels that person Me. Confirming your voice updates the labels for retained recordings. Ordinary recordings wait for confirmation.
- Other speakers are labeled **Speaker 1**, **Speaker 2**, and so on per conversation (or **Others** in summaries) and never pile up in confirmation prompts.
- Voiceprints of unconfirmed speakers are automatically deleted once all recordings containing them pass the retention window, while transcribed text remains intact.

### When audio is transcribed

- **Everyday recording on Mac** requires at least one clear match to your voice for automatic transcription and a Timeline entry. A short line tentatively labeled as you is insufficient. Tacit uses ordinary system playback locally to remove echo.
- **Calls and meetings on Mac** require macOS 14.2 or later for detection. Zoom, Tencent Meeting, FaceTime and Webex can be detected when they use the microphone. WeChat, WeCom, DingTalk, Feishu/Lark, QQ, Telegram, Microsoft Teams, Slack and Discord need simultaneous input and playback from the same app. Once detected, a call can continue through mute while the original process keeps playing. Listening from the start, browser calls and simultaneous meetings may fall under the everyday rules.
- Detected meetings can be transcribed even before you confirm your voice. Tacit saves them separately and takes system audio only from the meeting app’s audio processes. Other sounds mixed by the same process or picked up by your microphone may still be included. Detection and buffering can extend the window slightly.
- **Windows** automatically transcribes when it recognizes your voice or a supported meeting app uses the microphone. Other system playback helps remove echo. See [Tacit for Windows](windows.md) for coverage.
- Outside meetings on Mac, Tacit skips microphone clips classified as music or singing, including your own singing along. Clips where you are mainly talking over background music are still recorded. TV dialogue or announcements from another device can still be picked up as speech. The music filter starts once its optional model is ready.
- **On Android**, daily recording uses the microphone. It pauses during speaker playback and continues with headphones or Bluetooth. The local music classifier (`ced-tiny`) filters out music and singing. With your permission, [call and meeting recording](android-and-sync.md#record-calls-and-meetings) can also capture the other side in supported apps. Daily recording needs 20 seconds of speech recognized as yours per conversation for automatic transcription. Newly recorded, confirmed calls and meetings are transcribed even if you only listen. Your current transcription settings apply, including sending speech to a cloud provider if you use one. Earlier recordings keep their existing rules.

On Android 1.1.0 and later, Tacit checks gaps in new daily recordings for quiet, short replies. If it finds one, you can listen to it in **Untranscribed recordings**. Tap **Transcribe on device** to turn that clip into text. A quiet reply does not count toward the 20 seconds that trigger automatic transcription. Noise can hide speech or sound like a reply. Earlier recordings, calls and meetings keep their existing rules.

On the computer that made the recording, open that day's timeline and choose **… → Recordings not transcribed…**. The item appears only when that day has recordings that automatic processing skipped (for example, because it didn't recognize your voice) or that used up their retries, with the original audio still on this computer. The timeline itself only mentions them when transcription failed. Each recording is one row with its time, how long people spoke and why it wasn't transcribed; recordings with only a few seconds of sound aren't listed. Play a whole recording or open it to play and deselect single clips, then choose **Transcribe…** and confirm. This computer transcribes them together and saves one text record on the current background service. Recordings you leave alone are deleted with the rest of the original audio when its retention period ends.

On Mac and Windows, today's timeline flags playable local recordings that have run out of transcription retries and are due for cleanup within 24 hours. With one-day retention the window is six hours. Open the reminder to review the recording on the day it began and decide whether to transcribe it. The reminder never uploads audio or extends retention.

On Windows, if recording or its model failed to start, turn **Recording** off and on in **Settings › Sources** for an immediate retry.

### Microphone selection on Mac

By default, Mac recording locks to the **built-in microphone** rather than following the system default input. This prevents macOS from switching Bluetooth headphones into low-quality hands-free call mode. You can switch to **Follow system default** or a specific microphone from the menu bar right-click menu or **Settings › Sources › Recording**; if the chosen device disconnects, Tacit falls back to the built-in microphone.

### Conversation grouping and summaries

Adjacent speech segments separated by no more than 10 minutes within the same meeting context (or all outside meetings) are grouped into a single **Conversation**:

- On Mac, open a conversation for a short summary and select the key point count to expand it. **Conversation** groups speech by speaker, keeps short answers and removes obvious repeated starts. Click a corrected name to see its original spelling. Switch to **Transcript** to check the wording or select and copy several lines together.
- On Mac and Android, select a key point with transcript sources to jump to the supporting words and briefly highlight them.
- On Mac, click a timestamp with a play icon to listen to the paragraph. Click again to stop. The highlight follows the speaker when individual lines have reliable timestamps. Playback is available on the Mac that made the recording while it still has the original audio within its retention period. Paragraphs with redacted text or a clip Tacit can't locate are available as text only.
- On Mac, once a non-private conversation with enough spoken content has been over for ten minutes, Tacit can use the Live summary model to write a title and a two- to four-sentence summary. The conversation length sets the limit for key points, from two to seven.
- Android writes summaries for its own recordings when you [set up and turn on a model on the phone](android-and-sync.md#8-summarize-a-conversation-optional). Those summaries follow the phone's app language, including when it's paired.

### Speech models

On Mac and Windows, Tacit downloads the basic local speech models for voice activity detection, speaker recognition, and SenseVoice transcription (about 280 MB in total) on first use and verifies every file with SHA-256. On Mac, before downloading, Tacit checks the speed of ModelScope, the project's GitHub Release mirror (`models-v1`), and upstream sources, then picks the fastest one.

On Android, [download the speech models from the home screen](android-and-sync.md#3-download-the-speech-models). The download is about 280 MB.

Choose local transcription in **Settings › Sources › Recording › Transcription** on Mac and Windows or **Settings › Speech transcription › Transcription** on Android to pick a quality level.

- **Fast** uses SenseVoice from the basic download. This is the default for everyday recording.
- **Precise** uses Qwen3-ASR 0.6B for Mandarin and mixed Chinese and English. The first download is about 1.88 GB.
- **High accuracy** is available on Mac for group discussions and technical terms. It uses Qwen3-ASR 1.7B, needs more memory and downloads about 4.70 GB on first use.

Confirm the download to start using a new model. The choice applies to future local transcriptions on this device. If the model becomes unavailable, automatic transcription falls back to Fast and keeps the audio on the device.

For one conversation, open it on the device that recorded it and choose **Transcribe again**. Only unedited parts with retained audio and reliable sentence timings are eligible. This updates the reading view. You can still switch back to the original transcript.

By default, transcription runs on the recording device. To use a cloud service, choose **Cloud** in **Settings › Sources › Recording › Transcription** on Mac or Windows, or **Settings › Speech transcription › Transcription** on Android. Select Alibaba Cloud Model Studio, SiliconFlow or an OpenAI-compatible provider. Enter the API key and use **Test connection**. The provider receives only the speech clips that need transcription. If the service fails or can’t be reached, Tacit uses the on-device model for that clip.

Speaker identification and separation run locally. Desktop apps send voice features to the hub and may send short samples for confirmation. A remote hub receives these too. Pairing a phone doesn’t copy the full recordings to the computer.

When a few lines in a conversation come out in another language (say, a stray English or Japanese word in Mandarin), Tacit listens to those lines again in the conversation's main language after it ends. Lines it now hears clearly are replaced in the readable view, lines that still don't make a sentence are collapsed, and the original transcript stays as first written. Mac and Android both do this.

## WeChat conversations (Mac & Windows, optional)

**WeChat conversations** is an optional source on Mac and Windows. It starts off by default. Open **Settings › Sources › Source plugins** and click **Add and enable** next to **WeChat conversations**.

- Adding **WeChat conversations** enables it immediately and places it in your Sources list. If you turn it off later, it stays in the list so you can re-enable it anytime.
- Existing installs that already had WeChat enabled stay active after upgrading and keep their existing record source identifier and history.
- Tacit reads the chat open in WeChat’s main window and keeps trying after you switch to another app. If WeChat is on another desktop, or minimized or closed to the tray on Windows, some messages wait until you return to it. Tacit never decrypts WeChat’s local database.
- On Mac, Tacit first uses the text WeChat makes available to accessibility software. If that fails, Tacit can recognize text from a screenshot when WeChat is in the foreground. This requires Screen Recording permission. On Windows, Tacit masks the message input area before text recognition. It skips the capture if it cannot locate the input area.
- Group messages appear on your timeline when you take part in the conversation or when they belong to one of your tasks. Other group messages stay searchable.
- When WeChat conversations is enabled, general Screen text skips WeChat to avoid duplicates; even when off, general Screen text strips WeChat's left chat list.
- Unopened chats, conversation lists and previews, unsent drafts, text inside images, and media/file preview windows are excluded. For Windows-specific notes and DPI/group-chat caveats, see [Tacit for Windows](windows.md#record-wechat-conversations).

## Save WeChat chats you forward to Tacit

WeChat 8.0.78 or later on your phone and WeChat for Mac can forward chat history to another app. Select the messages you want (up to 100 at a time): on your phone, long-press a message and choose Multi-Select; on Mac, right-click a message and choose Multi-Select. Then merge-forward them.

- **Android**: Choose to forward to another app, then pick **Tacit** in the share list. Your phone must be connected to Tacit on your computer. If it isn't, Tacit asks you to connect first.
- **Mac**: In the forward window, click **Other apps** and pick **Tacit** from the share menu. A small Tacit window opens. If Tacit isn't in the menu, turn on Tacit's sharing extension in System Settings.

- **Windows**: If you have the forwarded chat as a `.zip`, use **Open with › Tacit** in File Explorer or drop the file onto the Tacit window.

After that:

- Tacit reads only the text in the file WeChat hands over. It doesn't open attachments or go online. Photos and videos are skipped; text, links, file names, and emoji are kept.
- The first time, Tacit asks which name is yours. For a new group chat, it asks you to confirm the group's name once, or uses the first few speakers' names if you leave it blank. Each device remembers both. If Tacit has been reading that chat in the WeChat window on your Mac, both are filled in for you to confirm, on the Mac and on a phone connected to it.
- Messages appear in your Timeline at the time they were sent. Forwarding the same batch again adds nothing, and messages you deleted don't come back. If Tacit already recorded the same message from the WeChat window, or you forwarded it from another device, Tacit keeps the copy it got first, even when the window showed a different name or misread a character. When Tacit can't tell a copy from a new message, such as a one-character difference at the start or end of what both sides saw, or the same words from two people in a group, it keeps both. If the messages match a chat Tacit read from the WeChat window, they're listed under that chat's name, even if you saved them under another name.

## iPhone and Apple Watch (development builds)

- **iPhone** starts with recording off. Get consent before you start. A saved time on the timeline means audio has reached local storage. If you’re offline, you can record now and download the speech models later. The microphone cannot capture both sides of a phone or WeChat call.
- **Apple Watch** starts with a tap and can keep recording with your wrist down or your iPhone out of range. After a brief interruption, Tacit can try to resume in the foreground if watchOS allows it. If the arrow appears in the centre, tap to resume manually. Tap the waveform to play originals still on the watch. The paired iPhone handles transcription by default.
- **Direct to computer** lets the watch send new recordings straight to your Mac or Windows computer for local transcription. [Pair on the same network](../ios/README.md#send-new-recordings-directly-to-your-computer). The watch uses lossless compression and encryption to store new recordings. After stopping, keep Tacit open on the watch to transfer. If the connection drops, reopen Tacit on that network to continue.
- **Handoff** appears on the iPhone timeline while your watch is recording. Switch to iPhone now, allow auto handoff for this recording or record separately on both devices. For auto handoff, the phone must be unlocked, showing Tacit and able to reach the watch when charging starts or recording is interrupted. The watch checks that the phone is recording before it stops. Reconnecting or resuming a recording while the watch stays on its charger won’t trigger a switch. Expand a grouped entry to see each source. You can play originals saved on the phone. [Retention, transcription and deletion](privacy-and-data.md#apple-watch-development-build)
- **WeChat on iPhone** imports the ZIP you share or select. It doesn’t monitor WeChat. Tap the number of new messages to jump to the first one. Under **Settings → WeChat history**, search a chat name, sender or phrase to read it in context. An export has no stable chat ID, so different sets of speakers may appear separately.

## Local file plugins

On Mac and Windows, new local plugin installs are temporarily unavailable in Settings. Existing plugins continue to run on schedule when enabled. Manage them under **Settings › Sources › Source plugins**. Windows supports local drives and the file APIs used by the two official examples. [Installation and examples](plugins.md)

## Screen, Screen text & Browser

- **Screen activity** records the active app, window title, web page address, text and duration. Brief switches to another window lasting under 15 seconds stay merged into the original activity.
- **Screen text** recognizes text in the active window on this device so you can search it later. Turning off text recognition does not affect screenshot storage. Mac requires screen recording permission. Windows requires system OCR. For Chinese, install the Simplified Chinese text-recognition language pack from **Settings › Sources › Screen and web › Screen text › Open language settings**. Tacit also downloads a small local model on Windows to improve recognition of lines containing Latin letters.
- **Window screenshots** are encrypted and saved locally with screen activity. Saving them requires Screen Recording permission on Mac or system text recognition on Windows. Open the corresponding record to see the image. New Mac and Windows installations with a local hub keep screenshots for 30 days by default. In **Settings › Sources › Screen and web**, you can change the retention period, keep screenshots indefinitely or clear local screenshots. Clearing screenshots keeps text records and existing backups. Turning off **Screen activity** stops recording both window text and screenshots.
- **Image understanding**. On Mac or Windows with a local Background service, open **Settings › AI › AI processing › Models by task › Image understanding**. Reuse the Codex sign-in or API connection used for summaries, or choose a separate model. Image-capable OpenAI-compatible endpoints (including custom URLs) and the Anthropic API are supported over HTTPS or loopback. With your consent, Tacit sends a generated color chart to check the model before it starts sending window screenshots automatically. This can run even with local screenshot storage off. Uploads pause if the connection is unavailable. Changing the model or endpoint requires new consent. If the check fails, the other three tasks continue.
- **Browser**: Records visited pages and titles, merging consecutive visits to the same site into one record. On Mac, reading Safari history requires optional **Full Disk Access** (macOS prompts you to reopen Tacit when granted); if you don't need Safari history, you can skip Full Disk Access or disable the Browser source. On Windows, Tacit reads local browsing history from Chrome, Edge, Brave, and Firefox.

For password manager exclusions and privacy controls, see [Privacy & data](privacy-and-data.md).
