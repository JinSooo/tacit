English | [简体中文](zh/faq.md)

# FAQ

[Can't install Tacit](troubleshooting.md#tacit-wont-open-or-your-system-blocks-it) · [Cost](#how-much-does-it-cost-to-run) · [Audio privacy](#does-recording-send-my-audio-to-the-cloud) · [Devices](#which-platforms-are-supported) · [Updates](changelog.md#how-to-update)

## Product & positioning

### How is Tacit different from screen-recording or rewind apps?

Tacit does not save screenshots or video, and it does not offer visual screen replay. It focuses on what you actually did and decided by reading your AI sessions, chats, and voice recordings, then organizing them into a daily Timeline where every summary links back to original records. Screen and browser records only provide the time skeleton (app names, window titles, and time spent); their text is searchable, but does not drive summaries.

### How is Tacit different from `AGENTS.md` or AI memory files?

Tacit never edits your `AGENTS.md`, `CLAUDE.md`, or other repository memory files. Instead of asking you to maintain static notes by hand, Tacit keeps an ongoing record of your work across sessions, chats, and meetings. Your AI tools can query current project progress or search past decisions on demand through MCP, and you can decide what (if anything) belongs in your project files.

### Does Tacit require an account or cloud subscription?

No. Tacit runs on your own devices, requires no login, provides no cloud data hosting, and collects no telemetry. The app itself is free and open source under the AGPL-3.0 license: anyone can use, modify, and self-host it. If you distribute a modified version or offer it as a network service, you must publish your changes under the same license.

### How much does it cost to run?

The app is free. Summaries use your own model allowance:

- If you use a locally signed-in Claude Code or Codex account, summary calls count toward that account's usage.
- If you configure an API provider or custom endpoint, calls are billed by that provider.

You can control cost under **Settings › AI › Schedule and usage** on Mac (**Settings › AI models** on Windows) by choosing when to summarize activities and setting a daily token limit. Tacit writes the Day overview after the day ends. When the daily limit is reached, Tacit pauses summary calls until the next day while draft activities continue to appear. Settings also shows your 7-day average daily token usage without estimating currency prices.

## Timeline, summaries & accuracy

### Why do new activities start with a hollow dot and change later?

As soon as records arrive, Tacit creates a draft activity immediately using deterministic rules and zero model calls, marked with a hollow dot. It shows the time, source icons, a title, and the most informative quote from the activity. Once an activity has been quiet for 30 minutes and its boundaries settle, a configured summary model can update its title and description in place. See [how the basic Timeline works in the current Mac development build](timeline-and-projects.md#how-activities-are-grouped-and-updated).

### Why aren't all apps or webpages I opened shown on the Simple timeline?

The Simple timeline is meant to be read continuously as a record of concrete actions, outcomes, and decisions. Records that only show browsing or window switching, empty replies such as "ok" or "continue", automated continuation runs, and evaluation sessions do not take up a slot on the Simple timeline.

Click **All records for this day** at the bottom of the Timeline (on Mac it's also in the **…** menu; on Windows you can switch to **Detailed**) to view every recorded item for that day, including records marked **Not on timeline**.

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

Not by default. Each device transcribes its own audio using on-device speech models, and original audio stays on the device where it was recorded. If you switch transcription to [a cloud provider](sources-and-recording.md#speech-models), only the speech clips that need transcribing are sent to that provider; the computer's background service never receives audio. When you pair Android with a computer, the phone syncs transcripts and eligible summaries and keeps its voice data on the phone.

### Will Tacit transcribe music, videos, or nearby conversations?

Tacit filters out audio that does not involve you:

- **Mac** requires a clear match to your voice for everyday automatic transcription. Tacit uses ordinary system playback locally for echo removal. Once the music model is ready, it also filters music and singing. Detected calls and meetings can be transcribed even if you stay silent. Their system audio comes from the meeting process. Sounds mixed by that process and anything the microphone picks up, including nearby voices, can still be recorded.
- **Windows** automatically transcribes when it recognizes your voice or a supported meeting app uses the microphone. Outside meetings, system audio is used only to remove echo.
- **On Android**, daily recording uses the microphone. It pauses during speaker playback and continues with headphones or Bluetooth. A local music classifier filters out music and singing. With your permission, [call and meeting recording](android-and-sync.md#record-calls-and-meetings) can also capture the other side in supported apps. Daily recording needs 20 seconds of speech recognized as yours per conversation for automatic transcription. Newly recorded, confirmed calls and meetings are transcribed even if you only listen. Your current transcription settings apply, including sending speech to a cloud provider if you use one. Earlier recordings keep their existing rules. If the phone is paired, eligible transcripts can sync to the computer.

See [Sources & recording](sources-and-recording.md) for the full list of meeting apps and voice confirmation rules.

### Can I disable specific sources like recording, WeChat, or browser history?

Yes. Every source has an independent toggle in **Settings › Sources** (on Mac, Screen activity, Screen text, and Browser are grouped under **Screen and web**). When a source is off, Tacit stops reading it and does not request its system permissions. **WeChat conversations** is optional. Choose **Add and enable** under **Source plugins** on Mac or **Add data source** on Windows. It stays in the list if you turn it off later. You can also pause all recording temporarily from the menu bar on Mac or the notification area on Windows.

### Why does recording download about 280 MB of basic speech models on first use?

Voice activity detection and speaker separation run on your device. Speech-to-text also runs locally by default. The basic speech models take about 280 MB to download. On Mac and Windows, Tacit starts the download when you first use recording. On Android, [start the download on the home screen](android-and-sync.md#3-download-the-speech-models).

## AI tools & MCP

### Which AI tools can connect to Tacit?

Recording and reading your history work on their own. You can connect an AI tool whenever you want it to look up records for you.

Tacit separates **reading sessions into your Timeline** from **letting AI tools query Tacit over MCP**:

- **Record sessions in the Timeline**. On Mac, choose among 16 tools in **Settings › Sources › AI sessions**. TRAE and Doubao Work can have gaps when local chat text is unavailable. [What each reader captures](sources-and-recording.md#ai-sessions)
- **One-click MCP connection**: Claude Code, Codex, and Claude Desktop in **Settings › AI** on Mac or **Settings › AI tools** on Windows (on Mac, Antigravity, Qwen Code, Kimi Code, CodeBuddy, Qoder CLI, and DeepSeek Harness also support one-click connect).
- **Any other MCP tool** (such as Cursor or Kimi CLI): Copy the standard MCP configuration from **Other AI tools** in **Settings › AI** on Mac or **Settings › AI tools** on Windows.

See [AI tools & models](ai-tools-and-models.md) for setup details and available MCP tools.

### Why doesn't Tacit auto-inject context at the start of every AI session?

Earlier versions used session-start hooks to inject a summary block into new prompts. In practice, that could insert stale text that Tacit later read back from the session log. Tacit now provides a `project` MCP tool. It prompts the AI tool to check progress when starting work in a repository. The AI tool decides whether to call it. Upgrading or reconnecting automatically cleans up older Tacit session-start hooks while leaving your other hooks untouched.

### Can AI tools modify or delete my records?

No. AI tools connect with a restricted identity. They can read and search. When you explicitly ask, they can append new records (`history_append`) and, on Mac, [make small changes you can undo](ai-tools-and-models.md#acting-for-you-in-tacit-mac), such as finishing a task or renaming a project. They cannot rewrite or delete records, or change settings. Appended text is checked for secrets before writing, and every read and write is logged under **Settings › Data & Maintenance › Run log** on Mac (**Settings › Maintenance › Run log** on Windows).

## Platforms, sync & privacy

### Which platforms are supported?

- **Mac**: Apple silicon Macs running macOS 14 or later.
- **Windows**: Windows 10 or 11 (x64) with Microsoft Edge WebView2 Runtime. You can host the shared timeline on this PC or connect it to an existing Background service. See [Tacit for Windows](windows.md).
- **Android**: arm64 phones running Android 9 or later.
- **Standalone background service**: Docker image (`ghcr.io/jinsooo/tacit-hub`) for `linux/amd64` and `linux/arm64` on Linux servers or Windows PCs with Docker Desktop (for Mac, Windows, and Android).
- **Unsupported / exploring**: Intel Macs are not supported. iOS is still being explored.

### Can I use the Android app without a Mac?

Yes. Android can record, transcribe, search, and share conversations on its own. **Settings › Phone conversation summaries** is optional. Pair with a computer when you want a shared timeline. See [how to get started on Android](android-and-sync.md#use-android-on-its-own).

### Why does macOS or Windows block Tacit on first launch?

- **On Mac**: Tacit is signed with a fixed self-signed certificate and is not notarized by Apple. Allow it once under **System Settings › Privacy & Security › Open Anyway** (or clear quarantine as shown on the download page). See [Mac upgrade instructions](installation.md#mac) if you are updating an older version.
- **On Windows**: The installer has no Windows code signature, so SmartScreen may block it. Verify the file came from the Tacit release and choose **More info › Run anyway**.

### What data can leave my device?

Tacit stores your history locally. Here are the ways data can leave your device.

1. **Summary model calls**: When using a cloud API or cloud-backed CLI for summaries, the text needed for summarization is sent to your configured provider.
2. **AI tool queries**: Records retrieved by an AI tool through MCP enter that tool's conversation context.
3. **Device sync (optional)**. Paired devices can exchange end-to-end encrypted records directly over the local network or Tailscale. If you enable a relay mailbox, it handles only ciphertext and can see delivery times and message sizes. You can self-host the mailbox or turn it off.
4. **Sharing from Android**. When you use **Share** on a conversation, Android passes readable text to the app you choose.
5. **Update check**: Mac, Windows, and Android fetch `https://tacit.jinso.top/latest.json` once a day with no cookies or device identifiers (Windows also fetches `windows-update.json` when installing a signed update). The static host can see the requesting IP address.

See [Privacy & data](privacy-and-data.md) for encryption, exclusion rules, and deletion behavior.

### What happens when I delete a record, or if I lose my encryption key?

- **Deleting a record** removes the original content from the database, leaves a content-free tombstone so re-imports won't bring it back, immediately withdraws affected summaries and Run log bodies, and propagates the deletion to paired devices.
- **Losing your key**: Database and audio keys are stored in macOS Keychain, Windows DPAPI, or Android Keystore. Export a key backup from **Settings › General › Automatic backup** on Mac or **Settings › Maintenance** on Windows and store it safely offline. If the key is lost and you have no backup, encrypted records cannot be recovered.
