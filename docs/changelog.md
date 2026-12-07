English | [简体中文](zh/changelog.md)

# Changelog

This page lists changes in released versions of Tacit. Dates are in UTC.

## How to update

- **Mac**. Open **Settings › General › Check for updates**. For 0.7.10 or earlier, follow the [installation guide](installation.md#first-launch-and-upgrades) to replace the app from the DMG and grant permissions again.
- **Android**. Open **Settings › Check for updates** and confirm installation when Android asks. From 0.7.6 or earlier, install the latest APK over the existing app. If you have a paired phone running 0.9.0 or earlier, update Tacit on the computer first. For manual installation, see the [Android installation guide](android-and-sync.md#use-android-on-its-own).

## Mac

### 0.15.0 (2026-12-07)

- In a conversation summary, select a key point to jump to the words it came from; they are briefly highlighted. Short conversations get fewer key points and long ones up to seven.
- Summaries spell names the way your projects and earlier confirmed speakers are spelled, when the transcript supports it.
- Supported meeting apps are transcribed and saved even before you confirm your voice, and your own speech in such a meeting is shown as **Me** until then. Only system audio from the time the meeting app is using the microphone is saved.
- Outside meetings, Tacit skips microphone clips that sound like music or singing, including when you sing along. Talking over background music is still recorded. The music model downloads in the background after recording starts.
- Other people in a conversation are numbered **Speaker 1**, **Speaker 2** in the order they speak, and a voice that says only a few words stays **Others**. Once your voice is confirmed, Tacit keeps only your voice.
- When AI tools search your records and few exact matches turn up, Tacit adds a few close matches labelled as such. An empty result says whether nothing has been recorded yet or nothing matched.
- Claude Code and Codex sessions keep your messages and the assistant's final replies, without the progress notes in between.
- Past days show basic Timeline entries before they are summarized, and a paired phone receives recent past days too.
- Browser history keeps being read after you delete the newest visits, and many settings, empty pages and messages are worded more clearly.

[Release details on GitHub](https://github.com/JinSooo/tacit/releases/tag/mac-v0.15.0)

### 0.14.1 (2026-12-05)

- Updating from inside Tacit no longer stops with **Update Error!**. This happened on some versions, for example when updating 0.13.0 to 0.14.0. Tacit 0.14.1 includes everything in 0.14.0.

[Release details on GitHub](https://github.com/JinSooo/tacit/releases/tag/mac-v0.14.1)

### 0.14.0 (2026-12-05)

- When a Timeline entry that is still waiting (a hollow dot) is summarized while you're looking, ink fills the dot and the new title appears in place. A new or updated overview for the day is written out line by line.
- On a Mac whose records no AI tool has looked up yet, the first lookup adds a line at the top of the Timeline, such as **Claude Code read your records for the first time**, with what it searched for and how many records it read. **See what it read** opens **Privacy › What AI has read**. When you reopen the window, **N AI reads today** counts up from the number you saw last time.
- The welcome window for new users writes an ensō, and the setup checklist shows **All set** before it closes.
- Reading pages use larger text with more space between lines and no divider lines. An empty or loading page says one quiet sentence.
- Expanding a recording or an AI session on the Timeline lists its first six turns by speaker; **Read the whole conversation** or **Read the whole session** opens the rest. **Me** is marked in the accent color.
- The sidebar footer, the menu bar panel and the detailed Timeline line up on the same edges. While recording is paused, the sidebar and the menu bar panel show **Paused** with **Until 10:47** underneath; the old single line was cut off and stayed in English.
- When you open today's Timeline on a phone with Tacit 0.12.0, this Mac right away summarizes the entries that have been quiet for half an hour, as it already does when you open today on the Mac.

[Release details on GitHub](https://github.com/JinSooo/tacit/releases/tag/mac-v0.14.0)

### 0.13.0 (2026-12-05)

- Tacit has a new icon, an ensō, and each row on the Timeline is easier to read.
- **Settings** is now six pages: **General**, **Sources**, **AI**, **Devices**, **Privacy** and **Advanced**. **General** shows whether **Automatic backup** is on, and **Privacy › What AI has read** lists what your AI tools looked up.
- The Timeline toolbar keeps only **‹ Today ›** and **…**. Use **…** to add a note (⌘N), open **All records for this day**, or show only some sources or devices; while that filter is on, the toolbar shows **Only: …** so you can clear it. Each activity also shows when it started and ended, and a note you add appears on its day right away.
- An open record shows **Copy** and **…**. Chats open with the messages around them, AI sessions read by speaker, AI replies keep their bold text, code and links, and Tacit keeps your place when you edit or switch pages.
- The menu bar panel has a search box: type and press Return to see the results in the main window. Search also remembers your recent searches, and **Marked quotes only** appears once you have marked something.
- New users can get started with one click, and choosing a model provider fills in its recommended model.
- If a model service's content review refuses part of your records, Tacit skips that part and keeps summarizing the rest, instead of telling you to check your model settings.
- Source status on the **Sources** page now follows the app's language, and VoiceOver can reach the menus that only show an icon.

[Release details on GitHub](https://github.com/JinSooo/tacit/releases/tag/mac-v0.13.0)

### 0.12.0 (2026-12-04)

- **WeChat conversations** now records the chat you have open even when WeChat isn’t in front. It reads messages directly from WeChat and recognizes them from the screen only when it can’t. In busy chats, messages are no longer missed because the time label has scrolled out of view.
- On the Timeline, work you pause or step away from for less than 10 minutes stays in one entry. Group chats you don’t reply to no longer get entries of their own. You can still search them.
- Messages that AI tools send on their own, such as when they resume a session, no longer appear as your words.
- The controls above the Timeline now fit on one line. **Delete recent records** is in the **…** menu, and recordings you can still transcribe are at the bottom of the page.

[Release details on GitHub](https://github.com/JinSooo/tacit/releases/tag/mac-v0.12.0)

### 0.11.0 (2026-12-04)

- On today’s timeline, **Delete recent records** removes the last 15, 60 or 180 minutes from every device. You see the exact period and number of records before confirming.
- Expand an activity to exclude it from summaries. The original records stay readable, and summaries that used them are removed.
- Select text in a public record to mark it, then find it later through search.
- **Settings › Maintenance › Encrypted incremental backup** saves a restore point to a folder you choose, about once a day. When you set up a new computer, Tacit asks whether to start fresh or restore from a backup. Back up the recovery key and original audio separately.
- **Settings › Maintenance › Diagnostics › Report a problem** shows which recording switches and permissions each device had at a time you choose.
- On Macs without Apple’s developer tools, Tacit no longer triggers the system prompt to install them.

[Release details on GitHub](https://github.com/JinSooo/tacit/releases/tag/mac-v0.11.0)

### 0.10.0 (2026-12-03)

- On days with activity from several devices, you can filter the timeline by device.
- When you change time zones, activities near midnight appear on the local date they started. The day’s overview follows those activities, and corrections still apply to the original entry.
- Select clips from a saved recording to transcribe them locally with Whisper. The first use downloads a model of about 574 MB.
- Use **Settings › Maintenance › Full data backup** on the computer that stores your history to back up encrypted text records and summarization settings. Keep original audio and recovery keys separately.
- Your AI tools can look up records by date, source or device without a keyword, and cite the passage they read from a specific version.

[Release details on GitHub](https://github.com/JinSooo/tacit/releases/tag/mac-v0.10.0)

### 0.9.1 (2026-12-02)

- In Settings, use Tab or Shift+Tab to move past a help button. Press Esc once to close the help and keep keyboard focus on the button.
- Pinned help follows light and dark appearance and closes when its button moves out of view.

[Release details on GitHub](https://github.com/JinSooo/tacit/releases/tag/mac-v0.9.1)

### 0.9.0 (2026-12-02)

- Settings now opens in the sidebar. Choose a light or dark appearance and an accent color in General. When you leave Settings, you return to the record or search you were reading.
- Devices & Connections brings together device permissions, Tailscale direct connections and the encrypted relay mailbox. The AI Tools page lists session recording separately from tools that can query your history.
- The timeline keeps gaps between activities and shows the recorded app name when a native icon is unavailable. Search by date and source even if you can't remember a keyword. Open the original to copy a quote with its source and time.
- Add WeChat or a local file plugin from Data Sources. For files, review the requested paths before installation and turn the plugin on when you're ready.
- Listen to a missed recording on the Mac that captured it and select clips to transcribe. In Maintenance, you can check whether a text backup opens with your key and see how much local space you can free.

[Release details on GitHub](https://github.com/JinSooo/tacit/releases/tag/mac-v0.9.0)

### 0.8.0 (2026-12-01)

- Tacit keeps WeChat messages on the correct day when a timestamp says “Yesterday” and waits for a readable date when the day is unclear. It also checks group names against the selected chat and can pick up short replies you send.
- Tacit can restart its background service if macOS previously disabled it. Quitting during a recording no longer waits indefinitely for the microphone or transcription worker.

[Release details on GitHub](https://github.com/JinSooo/tacit/releases/tag/mac-v0.8.0)

## Android

### 0.13.0 (2026-12-07)

- Search the conversations saved on this phone from the button beside **Settings**. Opening a result takes you to the matching words. **Copy** and **Share** give the readable text with its title, summary and speakers.
- In a conversation summary, tap a key point to jump to the words it came from. With Tacit 0.15.0 on the computer, long conversations can have up to seven key points, and summaries written on the phone spell names the way the computer knows them.
- A sentence spoken across the 30-second boundary between two recording files is recognized as one sentence, instead of losing the part at the boundary.
- If Tacit crashes while recording, Android starts recording again by itself about a second later.
- The home screen can download the speech models, and explains how long to talk before Tacit asks whether a voice is yours.
- **Untranscribed recordings** shows each recording's reason, and a recording whose transcription failed can be retried.
- After disconnecting from the computer, the phone keeps recognizing your voice and keeps the computer's audio retention. Shortening the retention asks first when it would delete original audio.
- Tacit keeps only your voice and opens faster, because it no longer stores a voiceprint for every sentence.

[Release details on GitHub](https://github.com/JinSooo/tacit/releases/tag/android-v0.13.0)

### 0.12.0 (2026-12-05)

- When a Timeline entry that is still waiting is summarized while you're looking, ink fills its dot. A new or updated overview for the day is written out line by line.
- Opening today's Timeline asks your computer to summarize the entries that have been quiet for half an hour right away, instead of at the next round on the hour. The computer needs Tacit 0.14.0.
- Pairing with a computer writes an ensō, then shows **Connected** and the computer's name.
- Reading pages use larger text with more space between lines and no divider lines, and **Me** is marked in the accent color.
- In **Settings**, group labels and notes line up with the text in the rows.

[Release details on GitHub](https://github.com/JinSooo/tacit/releases/tag/android-v0.12.0)

### 0.11.0 (2026-12-05)

- Tacit has a new icon, an ensō, and each entry on the Timeline is easier to read.
- **Settings** now starts with five rows: **Recording**, **Delete recent recordings**, **Connected computer**, **Audio retention** and **Advanced**. **Speech transcription**, **Phone conversation summaries**, **Background operation**, **Appearance** and **Free up space** moved to **Advanced**, and any of them that needs attention also shows on the first page.
- Chats and AI sessions open in place, and you come back to where you were. AI replies keep their bold text, code and links, and a corrected record shows the corrected text.
- Each activity on the Timeline shows when it started and ended.
- If the model service's content review refuses a conversation, **Phone conversation summaries** skips that conversation and keeps summarizing the rest, instead of reporting a settings problem.
- Disconnecting from the computer on the phone now also removes the phone from the computer's device list. The computer needs Tacit 0.13.0.

[Release details on GitHub](https://github.com/JinSooo/tacit/releases/tag/android-v0.11.0)

### 0.10.1 (2026-12-04)

- **Untranscribed recordings** no longer lists clips of noise that Tacit has already checked.
- **Settings › Free up space** can now delete the audio of a transcribed conversation even when some of its clips were only noise. The transcript is kept.

[Release details on GitHub](https://github.com/JinSooo/tacit/releases/tag/android-v0.10.1)

### 0.10.0 (2026-12-04)

- **Settings › Delete recent recordings** permanently removes the last 15, 60 or 180 minutes of this phone’s recordings and transcripts, including the part being recorded now. The connected computer deletes its copy at the next sync.
- At the end of a phone conversation, choose **Exclude from summaries** to keep the transcript out of future summaries.
- When recording is off, Tacit reminds you to tell people before recording in-person conversations.

[Release details on GitHub](https://github.com/JinSooo/tacit/releases/tag/android-v0.10.0)

### 0.9.0 (2026-12-03)

- On days with activity from several devices, choose a device on the timeline to see its activities.
- When your phone and computer use different time zones, the timeline groups activities and recordings by the date they started on your phone’s clock. The day’s overview follows the activities shown.

[Release details on GitHub](https://github.com/JinSooo/tacit/releases/tag/android-v0.9.0)

### 0.8.0 (2026-12-02)

- Connect your phone to Tacit on Mac or Windows from Settings. You can read the Tailscale and relay mailbox instructions before pairing. After pairing, the connection page shows the computer's name, mailbox status and last successful sync.
- Tap a line in a transcript to hear the original on the phone that recorded it, when the matching audio is still available.
- Choose the app's appearance and accent color in Settings. Free Up Space shows how much space the timeline cache and transcribed audio each use, so you can choose what to clear.
- When you switch computers, the pairing screen explains which earlier transcripts can be sent. Recordings stay on the phone, and edits to an earlier transcript go back to the computer that holds it.

[Release details on GitHub](https://github.com/JinSooo/tacit/releases/tag/android-v0.8.0)

## Windows

See [GitHub Releases](https://github.com/JinSooo/tacit/releases) for the Windows release history.
