English | [简体中文](zh/privacy-and-data.md)

# Privacy & data

Tacit is designed to keep your personal history under your own control while being completely transparent about what stays on your devices and what can leave them.

## What stays on your device vs. what can leave

> [!IMPORTANT]
> You can record and read your history on your device. If you choose a cloud model for summaries or connect an AI tool to look up records, the text needed for those actions goes to those services. Tacit collects no telemetry and offers no cloud data hosting.

| Data or action | Stays local? | Details |
| --- | --- | --- |
| **Database (`history.db`)** | Yes | Encrypted locally with SQLCipher. |
| **Screenshots** | Memory only | Used transiently in memory for Screen text extraction and never written to disk. |
| **Screen text** | Yes | From Mac 0.18.0, text is searchable for 48 hours after the activity ends, then cleared from the active database and search index while the app, title, URL, duration, and capture method remain. Earlier versions have no 48-hour expiry. |
| **Original audio** | Yes (by default) | Cloud transcription sends speech clips to your chosen provider. Encrypted locally on the recording device; retained for 7 days by default (configurable to custom days or **Don't auto-delete**). |
| **Your own words on the phone** | Yes | From Android 0.27.0, until a conversation has 20 seconds of your recognized speech, the phone turns just your sentences into text with its on-device model and shows them faintly on the timeline. They are not uploaded even with cloud transcription on, search and AI tools cannot read them, and they are cleared once the whole conversation is transcribed or the audio expires. |
| **Summary model requests** | Depends on model | Sent to the provider you configure in **Settings › AI › Summarize records** on Mac or **Settings › AI models** on Windows (Anthropic, OpenAI-compatible API, the model service used by your signed-in Claude Code / Codex account, or a self-hosted OpenAI-compatible endpoint). |
| **Android conversation search and sharing** | Search stays on the phone | **Search** uses local transcripts and computer timelines already saved on the phone. **Share** hands the conversation text to the Android app you choose. **Copy** puts the same text on the clipboard. |
| **AI tool queries (MCP)** | Depends on tool | Records returned by `project`, `search`, `timeline`, or `get` enter that AI tool's conversation context. |
| **Relay mailbox (optional)** | Encrypted in transit | Carries only HPKE end-to-end encrypted envelopes and deletes them after pickup. The relay can observe timing and size, never plaintext. Can be self-hosted or disabled. |
| **Daily update check** | Metadata only | Mac, Windows, and Android fetch `https://tacit.jinso.top/latest.json` once a day with no cookies or device info (Windows also fetches `windows-update.json` when installing a signed update). The hosting provider can see the requesting IP address. |

An unread reply already sent to the relay mailbox can still contain expired screen text, encrypted for the paired device and kept by the mailbox for up to 30 days by default.

Current summaries use screen titles only, and older task citations and encrypted model-call snapshots kept for 7 days can still contain screen text.

## Encryption and key backups

- **Mac**: The SQLCipher database key and local audio/buffer encryption key are stored in **macOS Keychain**. Pending uploads are scrubbed for secrets and encrypted on disk before syncing, then deleted once confirmed by the background service.
- **Windows**: The SQLCipher database master key, local audio key, and pending upload buffer are protected with **Windows DPAPI** tied to your Windows account.
- **Android**: The local database uses SQLCipher and audio files use a random data key wrapped by **Android Keystore**.
- **Standalone server**: An external read-only `master.key` file stored outside the data directory protects `secrets.enc` (which holds the database key, device keys, API keys, and relay tokens).

> [!WARNING]
> If your encryption key is lost and you do not have a backup, Tacit cannot recover your encrypted database. If the database exists but its key is missing, Tacit refuses to overwrite it with a new key and prompts you to restore from backup.

Export a key backup from **Settings › General › Automatic backup** on Mac or **Settings › Maintenance** on Windows and keep it in a password manager or offline storage separate from your data directory. On a Mac using its local background service, a reminder appears on the Timeline once there are at least 1,000 records and automatic backup is off. This reminder is independent of the Setup checklist.

To check an existing backup, open **Settings › Data & Maintenance › Full backup and verification › Verify text backup** on Mac or **Settings › Maintenance › Verify text backup** on Windows and choose a copy of `history.db` made after the background service was stopped. For a Mac backup, paste the exported `db-key` line or its hexadecimal key. For a Windows backup, place the matching `secrets.enc` beside the database and paste the exported master key. Tacit opens a temporary encrypted copy locally and reports the record count and dates of the oldest and newest records. Back up the original audio files separately.

## Daily backups and moving to a new computer

1. On the old Mac, open **Settings › General › Automatic backup** (on an old Windows PC, **Settings › Maintenance › Automatic backup**) and choose a folder on your backup drive. Tacit creates **Tacit Backups** there. The first backup saves the encrypted text library. Later backups reuse blocks already on the drive. While the Hub is running it checks every 15 minutes and saves a new restore point when the previous one is at least a day old. Use **Back up now** before moving computers.
2. Save the old computer’s key separately. Back up original audio from each recording device if you want to keep them.
3. On the new computer, choose **Restore from backup** at first launch, or open it from **Settings › General › Automatic backup** on Mac (**Settings › Maintenance** on Windows) while the local library is still empty. Choose the backup folder, select the restore point by date and enter the old computer’s key. Tacit verifies the backup, installs the text history under the new computer’s protected key, and can then open it normally. Pair your other devices with the new computer.

A restore point contains the library as it was when saved, including quote marks, summary exclusions and deletion markers. An older point may still contain something you deleted later. Keep the whole **Tacit Backups** folder together because points share blocks. Tacit refuses to replace a destination that already has history, deletion markers or remote device pairings. A version 1 full backup bundle can also be selected for desktop restore.

## Full backup bundles and command-line restore

Use **Settings › Data & Maintenance › Full backup and verification › Full data backup** on Mac or **Settings › Maintenance › Full data backup** on Windows to choose a destination. Tacit atomically creates a new `tacit-backup-…` directory. The bundle contains the encrypted `history.db`, summarization model configuration, encrypted `secrets.enc` when the server mode has one, and a version, timezone, and SHA-256 checksum manifest. It excludes original audio, viewer caches, extension code, and plaintext keys. Tacit checks the source before and after copying so a write in progress aborts the backup, and it never overwrites an existing bundle.

The same format is available from the CLI:

```sh
bun hub/src/cli.ts backup create --data-dir <data-directory> --output <new-backup-directory>
bun hub/src/cli.ts backup verify --bundle <backup-directory>
bun hub/src/cli.ts backup restore --bundle <backup-directory> --data-dir <empty-new-data-directory> --key-stdin
```

`verify` without a key checks the package files and checksum manifest. Supplying the current data directory or a key on standard input also decrypts and checks the history database. `restore` only accepts an empty target directory, verifies before writing, and is intended for moving the complete text history to another machine or a self-hosted server. It does not merge two data directories. Restore the Mac Keychain key, Windows root key, or the server’s external root key separately according to that platform’s instructions. Original audio must also be restored from the recording device’s own backup.

Restoring a backup carries over a configured Hub timezone. If the old Hub followed system time, the restored Hub follows the new machine’s timezone. An explicit `TZ` on the new machine takes precedence.

## Export and import your text records

To take your records elsewhere, open **Settings › Data & Maintenance › Data management › Text records** on Mac and click **Export…**. Tacit writes a folder with one Markdown file per day (overview, activities and original passages), a `records.jsonl` file with every text record, a manifest and a short readme. Private records are left out unless you tick **Include private content**. Deleted records, audio, keys and settings are never exported. The export is not encrypted, so keep it somewhere private.

**Import…** on the same row reads a Tacit export folder back. Records you already have, or have deleted, are skipped.

On Android, open **Settings › Export and import**. The phone exports only its own text records to a ZIP file and can import that file again later.

## Built-in exclusions, Private records & secret blocking

### Automatic capture exclusions

- **Password managers**: Screen capture automatically skips common password managers (such as Apple Passwords, Keychain Access, 1Password, Bitwarden, LastPass, Dashlane, Proton Pass, and on Windows also KeePass, KeePassXC, Enpass, RoboForm, NordPass, and system credential/lock screens). On Windows, Tacit also skips password fields and avoids screenshot text recognition in windows that contain them or in recognized remote desktop and virtual machine windows.
- **App and website exclusions on Mac (0.18.0 and later)** apply to future screen captures and browser visits on this Mac, including subdomains. Open **Settings › Privacy › Exclude apps and websites** or **Settings › Sources › Screen and web** to edit the same list. Resuming capture does not import visits made during the exclusion. Existing records stay searchable. Audio, WeChat and AI sessions have separate controls. For a browser that does not expose its address reliably, exclude the app or pause capture. Active rules are stored locally. After removal, a hash and time range remain to prevent backfill.
- **Private browser windows**: Detected by window title. Because browser titles vary across browsers and languages, some private windows may not be detected—pause Tacit manually before handling sensitive information.
- **Pause anytime**: Use the menu bar left-click panel or shortcut on Mac, or the notification area tray icon on Windows, to pause all capture temporarily without changing your per-source toggles.

### Secret redaction

A fragment without the beginning or end of a private key can go undetected. Exclude sensitive apps before recording.

Before any record is written to disk or appended by an AI tool, Tacit scans for known API key, token, and credential patterns and blocks them so they are never stored. Pattern matching cannot recognize every secret format, so avoid pasting credentials into tracked chats or notes.

### Private records

When you mark a record **Private** (`private`), you can still search for it and read it in Tacit on an Admin device. Tacit loads the original into memory for viewing and does not sync it to View-only devices.

Connected AI tools cannot read the title, excerpts, or text. Their searches and timelines skip the record. Even if a tool has an earlier version’s ID, Tacit only tells it that the record is private. To let AI tools read the record, remove the Private designation first.

Tacit also excludes private records from Ask evidence, summaries, daily overviews, project progress, and desktop widgets.

## Deletion, corrections & Run log

### Free up space on this device

On Mac, open **Settings › General › Free up space on this Mac**. On Android, open **Settings › Free up space**. On Windows, use **Settings › Maintenance › Free up space**. You’ll see how much space you can reclaim from each of two sources. You can clear the local viewing cache and download it again the next time this device syncs. To remove recordings, review the size and confirm. Only recordings with saved transcripts qualify. You can still read the transcripts, and any recordings awaiting transcription stay on this device.

### True deletion

A hub administrator can choose **Delete recent records** (on Mac, at the bottom of the pause menu in the sidebar or the menu bar panel, or in **Settings › Privacy**; on Windows, next to the date on today's timeline) and select the last 15 minutes, 1 hour or 3 hours. The preview shows the exact period and number of records across all devices, including corrections. Overlapping records are deleted in full. If the selection changes before confirmation, review the new preview. Records that have yet to sync can arrive later. Existing backup copies are separate.

On an Android phone, **Delete recent recordings** in Settings removes the last 15 minutes, 1 hour or 3 hours of that phone's recordings and transcripts, including audio waiting to be transcribed and the part being recorded now. The connected computer deletes its copy at the next sync. Computers the phone was paired with before keep theirs.

Deleting a record in Tacit permanently deletes its content from the database:

- Only a content-free tombstone remains so re-importing history does not bring deleted items back.
- Affected summaries, task details, and the **Now** cache are withdrawn immediately until regenerated from remaining records.
- Deletions sync bidirectionally to paired devices; online devices clear pushed summaries immediately, while offline devices clear them the next time they connect.
- To limit accidental mass deletion from remote devices, remote deletions of records created on *other* devices are capped at 200 per minute and 1,000 per 24 hours (deleting a device's own records or deleting locally on the Mac hosting the background service has no such limit).

### Keep the original and exclude it from summaries

A Hub administrator can exclude a timeline segment from summarization: on Mac, right-click the segment (or expand it and use the row at the bottom) and choose **Remove from summaries…**; on Windows, expand it and choose **Exclude from summaries**. Check which originals the segment contains before confirming. An original shared by several segments is excluded wherever it was used. Tacit withdraws the summaries that used it and skips it when building new summaries. You can still open the original in History. An AI tool that already has access can still search for it and read it.

You can also exclude one of the phone's own recordings on Android: open the conversation and choose **Remove from summaries…** at the end. Connected computers learn about it after the next sync.

Android also applies this choice to conversation summaries written on the phone. After syncing directly or through the mailbox, the phone removes summaries that used the excluded transcript and skips any conversation that contains it. A model response still in progress when the phone receives the change is discarded. Until an offline phone syncs, it may still show or create a summary. The original transcript keeps its existing access permissions.

If the phone sends that transcript to a new Hub, the exclusion travels with it. An older Hub must be upgraded before it can receive the excluded transcript. Other eligible transcripts continue to sync.

### Mark a passage you want to find again

Select text in a public original on Mac or Windows and mark the passage. Open it from Search to read the selected version, including after a later correction changes the wording. The mark refers to that version and selection. Making the original private or deleting it removes the mark. Removing a mark keeps the original.

### Run log retention

**Settings › Data & Maintenance › Run log** on Mac (**Settings › Maintenance › Run log** on Windows) shows model summary runs, AI tool reads, and background operations. Model inputs, outputs, and project progress snapshots are stored encrypted locally for **7 days** and expire automatically. Deleting any original record clears all stored Run log bodies in the same transaction while keeping content-free metadata.

Your Hub keeps encrypted operation events for up to **30 days**. They contain times, steps, counters, error categories, and opaque IDs. Under **Report a problem**, choose a time range and operation type, preview the metadata, and decide whether to copy it. The report expires with its oldest evidence. You control any copies you share.

## Local data location & sharing diagnostics safely

Tacit stores its data under `~/Library/Application Support/tacit/` on Mac and `%LOCALAPPDATA%\tacit-data` on Windows. Nothing is written into your source repositories.

When reporting an issue, use **Settings › Data & Maintenance › Diagnostics › Preview and copy…** on Mac or **Settings › Maintenance › Diagnostics › Preview and copy…** on Windows. Diagnostics include versions, component states, counters, and fixed error categories. They exclude record text, titles, search terms, project names, and raw error details. Never share your data directory, key backup, original audio, or screenshots containing private information.
