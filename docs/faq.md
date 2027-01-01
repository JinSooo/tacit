English | [简体中文](zh/faq.md)

# FAQ

[Can't install Tacit](troubleshooting.md#tacit-wont-open-or-your-system-blocks-it) · [Cost](#how-much-does-it-cost-to-run) · [Audio privacy](#does-recording-send-my-audio-to-the-cloud) · [Devices](#which-platforms-are-supported) · [Updates](changelog.md#how-to-update)

## Product & positioning

### How is Tacit different from screen-recording or rewind apps?

Tacit does not record screen video. On new Mac and Windows installations with a local hub, screen activity keeps encrypted screenshots of the active window on this computer for 30 days by default. Open a record to see its image. Change how long to keep screenshots, keep them indefinitely or clear them in **Settings › Sources › Screen and web**. Sending images to the selected model requires separate consent in **AI**. It focuses on what you actually did and decided by reading your AI sessions, chats, and voice recordings, then organizing them into a daily Timeline where every summary links back to original records. Screen and browser records only provide the time skeleton (app names, window titles, and time spent); their text is searchable, but does not drive summaries.

### How is Tacit different from `AGENTS.md` or AI memory files?

Tacit never edits your `AGENTS.md`, `CLAUDE.md`, or other repository memory files. Instead of asking you to maintain static notes by hand, Tacit keeps an ongoing record of your work across sessions, chats, and meetings. Your AI tools can query current project progress or search past decisions on demand through MCP, and you can decide what (if anything) belongs in your project files.

### Does Tacit require an account or cloud subscription?

No. Tacit runs on your own devices, requires no login, provides no cloud data hosting, and collects no telemetry. The app itself is free and open source under the AGPL-3.0 license: anyone can use, modify, and self-host it. If you distribute a modified version or offer it as a network service, you must publish your changes under the same license.

### How much does it cost to run?

The app is free. Summaries use your own model allowance:

- If you use a locally signed-in Claude Code or Codex account, summary calls count toward that account's usage.
- If you configure an API provider or custom endpoint, calls are billed by that provider.

You can control cost under **Settings › AI › Schedule and usage** by choosing when to summarize activities and setting a daily token limit. Tacit writes the Day overview after the day ends. When the daily limit is reached, Tacit pauses summary calls until the next day while draft activities continue to appear. Settings also shows your 7-day average daily token usage without estimating currency prices.

## Timeline, summaries & accuracy

### Why do new activities start with a hollow dot and change later?

As soon as records arrive, Tacit creates a draft activity immediately using deterministic rules and zero model calls, marked with a hollow dot. It shows the time, source icons, a title, and the most informative quote from the activity. Once an activity has been quiet for 30 minutes and its boundaries settle, a configured summary model can update its title and description in place. See [how the basic timeline works on Mac](timeline-and-projects.md#how-activities-are-grouped-and-updated).

### Why aren't all apps or webpages I opened shown on the Simple timeline?

The Simple timeline is meant to be read continuously as a record of concrete actions, outcomes, and decisions. Records that only show browsing or window switching, empty replies such as "ok" or "continue", automated continuation runs, and evaluation sessions do not take up a slot on the Simple timeline.

Click **All records for this day** at the bottom of the Timeline (also in the **…** menu) to view every recorded item for that day, including records marked **Not on timeline**.

### What if Tacit summarizes something inaccurately or assigns it to the wrong task?

Every summary links back to its original records so you can verify important details directly. If AI remembered a detail wrong:

1. Open the project page (or click **Task history** from an expanded activity).
2. Open **What AI remembers**.
3. Use **This is wrong** on a row to rewrite it (your version replaces the automatic text while keeping the original records), or **Doesn't belong here** to move the underlying activity out so the next summary pass re-assigns it.

Your corrections always take precedence over automatic summaries.

### How does Tacit handle multiple things happening at the same time?

Activities where you actively speak or type—such as running two AI coding sessions while on a voice call or replying to chat—each stay as their own overlapping activity instead of slicing one session into repeated fragments. Incoming chat messages that you have not replied to will not split an active session either.

### How do I change the language of the app and summaries?

Tacit supports English and Simplified Chinese. Fresh installs follow your system language (upgrades from earlier Chinese versions stay in Chinese).

- **Mac & Windows**: Change the language in **Settings › General** (Follow system, 中文, or English).
- **Android**: Change the app language in Android system settings.

Shared timeline and project summaries follow the app language set by the computer that manages Tacit. A standalone server can also set its language with `TACIT_LANGUAGE`. Conversation summaries written on Android use Tacit's app language on that phone. Changing the language affects future summaries. Existing summaries, quotes, file paths, and names stay as written.

## Recording & sources

### Does recording send my audio to the cloud?

Transcription runs on the recording device by default. Pairing syncs phone transcripts and eligible summaries without sending the original audio to the computer. For speaker identification, desktop apps send voice features and sometimes short confirmation samples to the hub. This also applies to a remote hub.

[Cloud transcription](sources-and-recording.md#speech-models) sends speech clips to your provider. Cloud backups can also place encrypted audio in the storage you choose.

### Will Tacit transcribe music, videos, or nearby conversations?

Tacit filters out audio that does not involve you:

- **Mac** requires a clear match to your voice for everyday automatic transcription. Tacit uses ordinary system playback locally for echo removal. Once the music model is ready, it also filters music and singing. Detected calls and meetings can be transcribed even if you stay silent. Their system audio comes from the meeting process. Sounds mixed by that process and anything the microphone picks up, including nearby voices, can still be recorded.
- **Windows** automatically transcribes when it recognizes your voice or a supported meeting app uses the microphone. Outside meetings, system audio is used only to remove echo.
- **On Android**, daily recording uses the microphone. It pauses during speaker playback and continues with headphones or Bluetooth. A local music classifier filters out music and singing. With your permission, [call and meeting recording](android-and-sync.md#record-calls-and-meetings) can also capture the other side in supported apps. Daily recording needs 20 seconds of speech recognized as yours per conversation for automatic transcription. Newly recorded, confirmed calls and meetings are transcribed even if you only listen. Your current transcription settings apply, including sending speech to a cloud provider if you use one. Earlier recordings keep their existing rules. If the phone is paired, eligible transcripts can sync to the computer.

See [Sources & recording](sources-and-recording.md) for the full list of meeting apps and voice confirmation rules.

### Can I disable specific sources like recording, WeChat, or browser history?

Yes. Every source has an independent toggle in **Settings › Sources** (Screen activity, Screen text, and Browser are grouped under **Screen and web**). When a source is off, Tacit stops reading it and does not request its system permissions. **WeChat conversations** is optional. Open **Source plugins** and click **Add and enable** next to it. It stays in the list if you turn it off later. You can also pause all recording temporarily from the menu bar on Mac or the notification area on Windows.

### Why does recording download about 280 MB of basic speech models on first use?

Voice activity detection and speaker separation run on your device. Speech-to-text also runs locally by default. The basic speech models take about 280 MB to download. On Mac and Windows, Tacit starts the download when you first use recording. On Android, [start the download on the home screen](android-and-sync.md#3-download-the-speech-models).

## AI tools & MCP

### Which AI tools can connect to Tacit?

Recording and reading your history work on their own. You can connect an AI tool whenever you want it to look up records for you.

Tacit separates **reading sessions into your Timeline** from **letting AI tools query Tacit over MCP**:

- **Record sessions in the Timeline**. On Mac and Windows, choose individual tools in **Settings › Sources › AI sessions**. TRAE and Doubao Work can have gaps when local chat text is unavailable. [What each reader captures](sources-and-recording.md#ai-sessions)
- **One-click MCP connection**: Open **Settings › AI** and choose a tool under **Query records with AI tools**. [Supported tools](ai-tools-and-models.md#built-in-connections)
- **Any other MCP tool** (such as Cursor or Kimi CLI): Copy the standard MCP configuration from **Other AI tools** in **Settings › AI**.

See [AI tools & models](ai-tools-and-models.md) for setup details and available MCP tools.

### Why doesn't Tacit auto-inject context at the start of every AI session?

Earlier versions used session-start hooks to inject a summary block into new prompts. In practice, that could insert stale text that Tacit later read back from the session log. Tacit now provides a `project` MCP tool. It prompts the AI tool to check progress when starting work in a repository. The AI tool decides whether to call it. Upgrading or reconnecting automatically cleans up older Tacit session-start hooks while leaving your other hooks untouched.

### Can AI tools modify or delete my records?

MCP clients can query non-private records. At your request they can add text with `history_append` or [import local images, audio and video](importing-media.md) with `history_import`. They can’t rewrite or delete the source through MCP. A tool that can run the local `tacit` command can also [mark tasks done, rename projects or pause recording](ai-tools-and-models.md#acting-for-you-in-tacit). Check the command and permissions in your client. You can undo some changes, but you can’t recover what happened during a pause.

## Platforms, sync & privacy

### Which platforms are supported?

- **Mac**: Apple silicon Macs running macOS 14 or later.
- **Windows**: Current source builds require Windows 10 version 1809 or later, or Windows 11 (x64). Published installers through Tacit 1.1.0 use the Microsoft Edge WebView2 Runtime. You can host the shared timeline on this PC or connect it to an existing Background service. See [Tacit for Windows](windows.md).
- **Android**: arm64 phones running Android 9 or later.
- **Standalone background service**: Docker image (`ghcr.io/jinsooo/tacit-hub`) for `linux/amd64` and `linux/arm64` on Linux servers or Windows PCs with Docker Desktop (for Mac, Windows, and Android).
- **Other devices.** Intel Macs aren’t supported. The iPhone app is in development and has no public release yet.

### Can I use the Android app without a Mac?

Yes. Android can record, transcribe, search, and share conversations on its own. **Settings › Phone conversation summaries** is optional. Pair with a computer when you want a shared timeline. See [how to get started on Android](android-and-sync.md#use-android-on-its-own).

### Why does macOS or Windows block Tacit on first launch?

- **Mac.** The app is self-signed and hasn’t been notarized by Apple. [Verify the download](trial-guide.md#install-on-mac) before opening. Already have Tacit? See [how to update](changelog.md#how-to-update).
- **Windows.** The installer is unsigned, so SmartScreen may warn you. [Check its source and the file](windows.md) before deciding whether to run it.

### What data can leave my device?

| Action | What goes where |
| --- | --- |
| Automatic summaries or questions in Tacit | The model provider receives relevant text. A fresh desktop installation may use an existing Claude Code or Codex sign-in even without MCP. |
| AI assistant searches | Retrieved content enters the assistant’s conversation and may reach its model provider. |
| Cloud transcription or online image descriptions | Transcription providers receive speech clips. If you separately authorize image descriptions, the model can receive active-window images even when screenshot storage is off. |
| Device pairing or a remote hub | Devices exchange authorized records. A phone can cache permitted text by default and may receive settings including API keys during pairing. Desktop voice identification sends voice features and any necessary confirmation clips to the hub. |
| Official Tacit Sync | Enabled by default after first pairing. It relays end-to-end encrypted messages and sees delivery times and sizes. You can disable it or run your own relay. |
| Cloud backups | Your storage provider receives encrypted backups that can include private records, recordings and screenshots. |
| Sharing or exporting | The destination app or folder receives the content you choose. Exported text and WAV files are unencrypted. |
| Update checks | All three apps fetch the [version list](https://tacit.jinso.top/latest.json) daily without cookies or device information. The host sees the request’s IP address. |

See [Privacy & data](privacy-and-data.md) for encryption, exclusion rules, and deletion behavior.

### What happens when I delete a record, or if I lose my encryption key?

- **Deleting a record** removes its text and immediately withdraws affected summaries. A deletion marker contains no record content. Paired devices receive the change when they sync. Manage exports and older backups separately. Clearing only audio keeps the transcript.
- **Mac and Windows.** Export the key backup in **Settings › General › Automatic backup**.
- **Android.** Use **Settings › Cloud backup › Copy phone recovery key**. Your computer’s key cannot unlock a phone backup.

Keep your keys separate from the backups. If you lose both a device’s key and its backup, Tacit can’t decrypt the corresponding data. [Backups and recovery](privacy-and-data.md)
