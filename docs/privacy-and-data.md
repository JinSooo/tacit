English | [简体中文](zh/privacy-and-data.md)

# Privacy & data

Tacit is designed to keep your personal history under your own control while being completely transparent about what stays on your devices and what can leave them.

## What stays on your device vs. what can leave

**[Imported files](importing-media.md)** stay encrypted on the device where you saved them until you delete them. Tacit does not send the originals to an online model, another device or a backup. Automatic recording and screenshot cleanup leaves them alone. Text in ordinary desktop records, including recognition results, can be searched by connected AI tools and included in history exports and backups. Keep your source files for recovery. After a desktop database restore, you can reselect a file under its original privacy setting to reconnect it, even on a new computer. The backup preserves deletion markers. Secret masking applies to extracted text. The saved original still contains what was in the file.

> [!IMPORTANT]
> You can record and search locally. New desktop installations may use a Claude Code or Codex sign-in for summaries. Pairing, cloud transcription, online image descriptions and backups each send different data. Tacit collects no telemetry and doesn’t host a cloud copy of your personal history.

| Data or action | Stays local? | Details |
| --- | --- | --- |
| **Database (`history.db`)** | By default | Encrypted locally with SQLCipher. Optional cloud backup sends encrypted history, including private records, to your own S3 or WebDAV account. |
| **Screenshots** | Encrypted locally on Mac and Windows | New installations with a local hub save screenshots of the active window with screen activity. Upgrades keep previous choices or ask before saving. Ordinary OCR processes images in memory only. Images expire after 30 days unless you change or disable expiry. Online descriptions send foreground window images to the selected model even if local storage is off. Images can contain private information and charges may apply. Screenshots stay out of sync, ordinary history exports and AI tool responses. New desktop backups include saved screenshots. Check the scope of older backups in Settings. Filtered descriptions remain as searchable record titles and can be synced, exported and read by authorized AI tools. Clearing images keeps descriptions. Deleting the record removes its local image. |
| **Screen text** | By default | Encrypted backups can retain earlier text. On Mac 0.18.0 and later and Windows 0.5.0 and later, text is searchable for 48 hours after the activity ends, then cleared from the active database and search index while the app, title, URL, duration, and capture method remain.  |
| **Original audio** | Yes (by default) | Cloud transcription sends speech clips to your chosen provider. Recordings are encrypted on the recording device and kept for 7 days by default. You can change the retention period or select **Don't auto-delete**. On Mac, Tacit can group encrypted clips from a recording in one file without changing audio quality or retention. New desktop backups include recordings from the local library, excluding those made while the computer was connected to another computer. Older configurations can exclude audio. Android backups include unexpired recordings stored on that phone. |
| **Identifying your own voice on desktop** | Depends on hub location | Mac and Windows send voice features to the hub and may send short samples for you to confirm. A remote hub receives these too. |
| **Saved voices** | Yes | With the speaker’s permission, select **Remember this voice** when naming them. Tacit encrypts the voiceprint on this device until you forget it or delete the source record. The original audio follows its own expiry setting. After it expires, you can still compare voices, but the sample can no longer be played here. |
| **Your own words on the phone** | Yes | From Android 0.27.0, until a conversation has 20 seconds of your recognized speech, the phone turns just your sentences into text with its on-device model and shows them faintly on the timeline. They are not uploaded even with cloud transcription on, search and AI tools cannot read them, and they are cleared once the whole conversation is transcribed or the audio expires. |
| **Quiet replies on Android** | On-device transcription | A short reply listed separately in **Untranscribed recordings** stays encrypted on the phone for the original retention period. Playing it does not start transcription. Even if cloud transcription is on, **Transcribe on device** uses the phone’s model and leaves the speaker unidentified. The text follows your usual sync settings. If you enabled encrypted audio backups, those backups can include the clip. |
| **Summaries and questions** | Depends on provider | The selected provider may receive relevant text. New installations try Claude Code by default or select Codex if it’s the only one installed. An active sign-in can use your quota for automatic summaries even without MCP. Review the provider in **Settings › AI › AI processing**. |
| **Android conversation search and sharing** | Search stays on the phone | **Search** uses local transcripts and computer timelines already saved on the phone. **Share** hands the conversation text to the Android app you choose. **Copy** puts the same text on the clipboard. |
| **AI tool queries (MCP)** | Depends on tool | Results from `project`, `now`, `search`, `timeline` and `get` enter the tool’s conversation. A device with access to the [server URL](ai-tools-and-models.md#connect-by-url-on-this-computer-or-another-device) and a valid key can query all non-private records. Sharing is off by default. After you start sharing, Tacit resumes it on the same private network when its background service restarts. Stopping sharing or revoking the last key cancels automatic recovery. Backups exclude MCP keys and sharing settings. A successful restore also invalidates existing MCP URL keys on the destination computer. Revoking a key leaves previously received data on that device. |
| **Phone pairing** | Encrypted between devices | The computer receives eligible past transcripts. The default View permission lets a phone download and cache authorized text. The phone may receive settings containing API keys before it asks to use them. [Review pairing](android-and-sync.md#pair-your-phone) first. |
| **Relay mailbox (on by default after pairing)** | Encrypted in transit | Carries only HPKE end-to-end encrypted envelopes and deletes them after pickup. The relay can observe timing and size, never plaintext. Can be self-hosted or disabled. |
| **Daily update check** | Metadata only | Mac, Windows, and Android fetch `https://tacit.jinso.top/latest.json` once a day with no cookies or device info (Windows also fetches `windows-update.json` when installing a signed update). The hosting provider can see the requesting IP address. |

An unread reply already sent to the relay mailbox can still contain expired screen text, encrypted for the paired device and kept by the mailbox for up to 30 days by default.

**Official Tacit Sync** starts by default after you pair a phone or another computer. Using one computer alone or connecting AI tools does not start the service. Active legacy mailboxes move to the official service. A disabled mailbox stays off and a self-hosted Sync service stays selected.

Tacit Sync sends a separately encrypted, read-only copy of each eligible new Android transcript to each paired admin computer. The service can see mailbox relationships, message sizes, timing, random identifiers, revision numbers and withdrawals. Each recipient decrypts and searches locally. An acknowledgment removes that recipient’s pending ciphertext. Grants last up to seven days. Expiry blocks access and scheduled cleanup removes expired ciphertext. A device that is offline may still show a withdrawn copy until it reconnects or the grant expires. Turning sync off leaves the regular history intact. Keep a separate backup for recovery.

Current summaries use screen titles only, and older task citations and encrypted model-call snapshots kept for 7 days can still contain screen text.

### Review saved voices

On Mac or Windows, open **Settings › Privacy › Saved voices**. On iPhone and Android, open **Settings** and select **Saved voices**. Expand a name to see each sample’s recording time. When the original audio is available, play it to check who spoke. Samples with the same name are grouped for browsing only.

Use **…** beside a sample to rename or forget that voiceprint. This leaves the original recording, previously confirmed names and other samples untouched. A name you confirm in a conversation becomes part of its text and follows that conversation’s sharing settings.

## Tacit on iPhone

You can read the iPhone policy offline in **Settings → Privacy policy**. Recording starts off. Get everyone’s consent before you enable it. Recording can continue while the phone is locked. Stop on the timeline or revoke microphone permission in iOS Settings. The camera scans pairing codes. WeChat import reads only the files you select.

Audio, transcripts and voice features are encrypted locally. The key stays in this iPhone’s keychain. Audio expires after seven days by default, including queued recordings. Adjust retention, forget your voice or delete records in the app. Saved transcripts survive normal audio expiry. Local diagnostics keep event types and times for seven days. Tacit collects no telemetry.

- On first use, the app downloads about 286 MB of models from ModelScope, GitHub or Hugging Face. The hosts receive the download request and IP address. Model downloads send no recordings or text. You can start recording offline.
- Pairing or changing computers sends eligible past and future text, including imported messages, edits and summaries. Sync leaves audio on the phone. The relay handles encrypted content. Disconnecting stops further sync. Copies on the computer remain.
- Optional cloud transcription sends eligible audio. Automatic summaries send eligible transcripts. Ask can send the question, follow-ups and relevant excerpts to your chosen service or computer. Review the recipient’s privacy policy before enabling it. Disabling a service stops future use. Contact the recipient about earlier requests.
- Encrypted backups can include private records and eligible audio. Larger iPhone recordings use an encrypted folder in Files. Keep that folder intact and store its recovery key separately. The file service you choose may sync exported files and folders. Cloud backups use your own storage provider. Exported text archives and WAV files are unencrypted. Record deletions propagate on sync. Manage exported copies and old backups separately.

## Encryption and key backups

- **Mac**: The SQLCipher database key and local audio/buffer encryption key are stored in **macOS Keychain**. Pending uploads are scrubbed for secrets and encrypted on disk before syncing, then deleted once confirmed by the background service.
- **Windows**: The SQLCipher database master key, local audio key, and pending upload buffer are protected with **Windows DPAPI** tied to your Windows account.
- **Android**: The local database uses SQLCipher and audio files use a random data key wrapped by **Android Keystore**.
- **Standalone server**: An external read-only `master.key` file stored outside the data directory protects `secrets.enc` (which holds the database key, device keys, API keys, and relay tokens).

> [!WARNING]
> If your encryption key is lost and you do not have a backup, Tacit cannot recover your encrypted database. If the database exists but its key is missing, Tacit refuses to overwrite it with a new key and prompts you to restore from backup.

On Mac and Windows, export a key backup from **Settings › General › Automatic backup** and keep it in a password manager or offline storage separate from your data directory. On a computer using its local background service, a reminder appears on the Timeline once there are at least 1,000 records and automatic backup is off. This reminder is independent of the Setup checklist.

On Android, open **Settings › Cloud backup › Copy phone recovery key**. Save each phone’s recovery key separately. Your computer’s key cannot unlock a phone backup.

To check an existing backup, open **Settings › Data & Maintenance › Database backup and verification › Verify text backup** and choose a copy of `history.db` made after the background service was stopped. For a Mac backup, paste the exported `db-key` line or its hexadecimal key. For a Windows backup, place the matching `secrets.enc` beside the database and paste the full key backup or an older master key. Tacit opens a temporary encrypted copy locally and reports the record count and dates of the oldest and newest records. This check covers the text library only.

## Daily backups and moving to a new computer

1. On the old computer, open **Settings › General › Automatic backup**. Choose a local folder, **Cloud drive…** or **S3 / WebDAV**. The first backup encrypts and saves text, recordings and screenshots. Later backups reuse existing blocks. While running, the Hub checks every 15 minutes and creates a restore point when the last successful backup is at least a day old. You can also start a backup before moving.
2. Store the full **key backup** separately in a password manager. **Copy it again after the first segment deletion and before moving computers.** The latest copy helps Tacit check deletions, privacy changes and withdrawn links. Paste the entire key backup when restoring.
3. Before moving, choose **Verify…** under **Automatic backup** on your old computer. Select a backup location and restore point, paste the full key backup you saved separately and choose **Verify**. Tacit restores text in a temporary library without changing your records. Review the record count, date range and segment deletion status. If you can’t confirm later deletions, make a fresh backup on the old computer and verify the latest point.
4. On the new computer, choose **Restore from backup** at first launch or open **Settings › General › Automatic backup › Restore…** while the local library is empty. Choose the original folder or enter the same cloud account and location. Select a date, paste the old computer’s full key backup and choose **Restore text**. Tacit verifies the restore point and protects the restored history with the new computer’s key. Pair your other devices again.

When you choose a **folder or file**, verification reads every listed recording and screenshot. This can trigger downloads in a synced folder. With a direct **S3 or WebDAV** connection, verification downloads the selected point’s entire text library, index and deletion log. It checks only the media index and can’t confirm the integrity of the recordings and screenshots. Downloads may incur data charges. Check for any recordings that were only partially backed up.

### What automatic backups include

New desktop backups include text (including private records), completed recordings and saved screenshots from the local library. **Recordings made while connected to another computer stay on the recording computer and are excluded from its automatic backups.** Switching back to the local service does not move them into the local library. Recordings and screenshots take extra space. Copies in the backup remain after local files expire or you clear them.

**Older setups may back up text alone or leave out recordings or screenshots.** Check **Settings › General › Automatic backup** before clearing local files. **Back up now** and daily backups keep the current scope. To include missing media, choose **Add recordings**, **Add screenshots** or **Add recordings and screenshots** and confirm. Choosing a new destination starts a backup with all three types.

After a backup, check the counts for records, recordings and screenshots. If recordings are included, those still in progress or being edited are retried on the next backup. A phone transcript already saved in the desktop library is included. For phone audio, join the drive backup from Android or set up an independent phone backup. Voice identification clips, credentials, device pairing keys, downloaded models and caches are excluded.

To save all media, choose **Restore from backup**, select a restore point and paste your complete key backup. Choose **Save all media…** and select a private folder. Tacit creates a new folder with **unencrypted** audio and images, plus timing information. You can do this even with an existing history. Text restoration is separate and does not import these files into the recorder. After a segment deletion, use the latest verified point. Deletions may take time to reach an offline backup. Keep older copies and any media you already extracted secure.

**For a single recording**, go straight to **Choose a recording…**, pick a date and time, then select **Save selected recording…**. You can skip **Verify backup** and leave your text library untouched. Older backups may show a number instead of a time. The new folder contains only the **unencrypted** audio files for that recording and their timing information. Choose a private folder.

When retrieving audio from the main computer’s backup, listing and saving recordings each check for deletions. This may download the full text library. Tacit reads only the selected recording’s media and skips other recordings and screenshots. You can try this with an online-only backup in your drive app. The app may fetch extra files or download an entire `.tacit-backup` file. If files are unavailable, check that syncing has finished and download the complete folder or file before retrying.

### Back up to Google Drive, Baidu Netdisk, OneDrive or Aliyun Drive

On a computer running a local Hub, open **Settings › General › Automatic backup**. Choose **Cloud drive…**. If your Mac shows **Choose location…**, open that menu first. Tacit encrypts the backup locally. Your drive app handles sign-in and uploads. The provider can see file names, sizes and times.

- **Daily backups**. Choose **Choose synced folder…** and select a dedicated folder available offline. Write to it from one computer only. Daily backups switch to this folder after the first successful save. Later saves write only new or changed blocks. Check your drive app to confirm the entire `Tacit Backups` folder has uploaded. Stopping backups keeps existing files.
- **A single copy**. If you have no synced folder, choose **Save encrypted file…** and upload the resulting `.tacit-backup` file yourself. Your automatic backup settings stay the same.

If you use **Google Drive** or **OneDrive**, keep the backup folder available offline. It will use space on this computer. If space is tight, save one encrypted file to an external disk and upload it from there. On **Baidu Netdisk** for Windows, first check whether your account supports automatic folder backup. If the option is unavailable on your device, or you use **Aliyun Drive** without a synced folder, upload the encrypted file manually.

After a conversation segment is deleted, Tacit also checks for a missing deletion update on the next scheduled check of a synced folder. If the folder was offline, reconnect it and confirm that a new restore point has uploaded before you switch computers.

Both options keep local originals. Store your **full key backup** separately in a password manager. A single file stays as it was when you saved it. **After deleting a record or segment, making a record private or removing an excerpt or link, save a new file and copy the full key backup again.** An old file and its matching old key can still restore content you withdrew later. Manage your drive’s version history and trash separately.

Before moving, download the full folder or single file. Choose **Verify…** and check the latest restore point. On the new computer, choose **Restore from backup** and select the downloaded folder or file. Text requires an empty library. You can save recordings and screenshots separately. Deleting a file in a synced folder can also delete the copy on your drive.

### What can I recover if only one device has backups on?

**Keeping a recording protects it from expiry on that device only.** To prepare for a lost device, back up the device that made the recording. Check the date and recording in the matching restore screen and try retrieving one. Reading a file back verifies one copy at that time. Two folders on the same drive account may share deletions.

**Match each file to its key.** A backup on the main computer includes text already saved there when the backup ran. Phone text still waiting to sync, phone audio and recordings made on another computer are excluded. A phone backup alone leaves out the computer’s library. Check **Automatic backup › Other devices** on the main computer for text counts by device at the last backup. Older versions may have no report.

To share one drive, choose a synced folder on the main computer. Pairing and upgrades do not enroll other devices.

1. On the main computer, open **Settings › General › Automatic backup › Other devices** and choose **Allow to join…** for the device.
2. On Android, open **Settings › Cloud backup** and join the main computer’s drive backup. On a linked computer, open **Settings › General › Backup and recovery** and choose **Copy recording key**. Save each device’s key and file name together in a password manager, away from the files. Confirm that you saved the key to start.
3. The device encrypts the file locally and tries to send it directly on setup and daily thereafter. If the main computer is off or only reachable through the relay, delivery waits for a direct connection. The main computer receives the encrypted file and never receives its recovery key. **Check the drive app to confirm the upload finished.** Independent backups keep running.

When the main computer receives a device backup or saves a single encrypted file, Tacit finishes writing it in its own directory before moving it to the destination on the same volume. On a different volume, the drive app may sync a temporary encrypted file before writing finishes. Cancelling a transfer leaves the previous complete backup in place. Use the files listed below for recovery and ignore files ending in `.part`.

If the original main computer breaks, download the files from the drive and recover them separately.

| What you need | Download | On the new device |
| --- | --- | --- |
| Main library and included local media | The entire `Tacit Backups` folder | On Mac or Windows, open **Restore from backup** and paste the main computer’s full key backup. When moving computers, choose **Verify backup** before restoring text to an empty library. You can save media separately. |
| Local phone text and recordings within the usual retention period, including private records | `Tacit Backups/Devices/Phone-….tacit-phone` | On Android, open **Settings › Cloud backup › Restore from file**. Use that phone file’s key, then restore text or save audio by date. |
| Complete, confirmed, uncut recordings made during this pairing, including private audio | `Tacit Backups/Devices/Computer-….tacit-backup` | On Mac or Windows, open **Restore from backup**, verify with the recording key and save audio by date. This file has no text library. |

Each successful daily backup from a phone or linked computer replaces the previous file for that grant. With daily backups alone, export recordings you want to keep before clearing local audio. Exported media is unencrypted. Stopping delivery or reception leaves existing drive files in place. Stopping daily drive backups on Android removes the key from that phone. Reconfirm after changing the main computer, pairing or drive. Old files, drive versions and trash may still contain material deleted later. Pairing a restored phone sends eligible older text to the new computer too.

### Replay recordings after local expiry

**Keeping a recording protects the local copy from expiry. Long-term storage encrypts eligible media at your backup destination.** Long-term storage starts off on every device. Pairing, text sync and daily backups leave it off. Archives can contain private records. Save each device’s key and matching folder name together in a password manager, separate from the files.

1. **On the main computer**, open **Settings › General › Automatic backup** and include text, recordings and screenshots. Choose **Turn on…** under **Long-term storage**. Local folders, synced drive folders, S3 and WebDAV are supported. Choose **Back up now** or wait for the next successful backup. Tacit reuses encrypted files and keeps earlier recordings and screenshots it can still verify. It does not pull expired recordings from older backups when you first opt in.
2. **On each other device**, first join the main computer’s daily drive backup as described above. Turn on **Long-term storage** separately in **Settings › Cloud backup** on Android or **Backup and recovery** on a linked computer. Each device uses its own recovery key and sends encrypted data only over a direct connection. Daily files still update as usual. Each archive has a separate folder.
3. **For everyday playback**, Tacit uses local audio first. On the original device, choose **Play from archive** when local audio is gone and the line can be verified. In a computer’s local library you can choose a line from a merged paragraph. Android needs a direct connection to the original main computer. You can cancel or retry. Local text remains readable offline. Export a linked computer’s standalone recordings as described below.

Extending the local retention period on a computer keeps existing archive playback available. Tacit remembers the IDs of local recordings already past the old deadline in its encrypted library. This does not bring back deleted recordings or extend what another computer can upload. For a large archive, use a current version of Tacit on the new computer. Older versions may be unable to read its complete index.

Before moving devices, confirm the upload in your drive app and download the latest complete copy. Spot checks cover only the files read during that check. A readable synced folder may still be waiting for upload. Try retrieving a recording on a different device before clearing local audio.

| Original device | What to keep | How to recover |
| --- | --- | --- |
| Main computer | All of `Tacit Backups` or the original S3 / WebDAV location | Verify a restore point with the original full key backup. Restore text to an empty library and export audio or screenshots separately. |
| Android | The entire `Tacit Backups/Devices/Phone-….archive` folder | In **Settings › Cloud backup › Restore from archive folder**, enter the original phone’s drive backup key. Choose the folder and an archive date. Verify before restoring text or saving audio by day. Older recordings may be in an earlier restore point. |
| Linked computer | Individual `.tacit-backup` files in `Tacit Backups/Devices/Computer-….archive` | On Mac or Windows, choose **Restore from backup**, open a file and export with the recording key from the original computer. These files contain no text library. |

**If you find text but no old audio on a new phone**, tap **Choose an archive date**. Long lists are grouped by month. If some archives contain only text, select **Only dates with recordings**. The list shows when each archive was written. Verify it to see the actual recording dates. Select the latest archive again to restore the most recent text.

New encrypted Android backups carry privacy restrictions forward even if a correction came from another device. An older backup may lack that information. On a replacement phone, open the same archive with its original key to retrieve recordings after restoring text. A later deletion or privacy change can block access to older copies.

**If verification fails**, keep the local originals. If you expect to be offline past the recording retention period, consider turning off automatic removal temporarily. Check that the folder has finished syncing, is complete and is still accessible. Damage to an older file can also pause new backups on the main computer. After fixing the problem, choose **Back up now**. On Android, choose **Save and recheck** if a warning mentions earlier files.

**Stopping long-term storage stops archive playback. Existing copies remain and daily backups continue.** Turning it off on the main computer also stops other devices from adding to that archive. They must confirm again when you turn it back on. Restoring on a new device does not transfer write access or line positions.

Local retention still applies, even to recordings that have yet to reach a backup. Deletions, cuts and withdrawals restrict retrieval. The phone applies withdrawals on its next connection. Audio it cannot verify may no longer be available in the new archive. An offline copy can only reflect changes known to that copy and the device. Manage downloads, standalone recordings, version history and trash separately.

### Use your own cloud storage

Cloud backups are off by default. Mac and Windows desktops running a local Hub connect directly to your storage. Tacit Sync never handles these backups. Use a separate bucket or folder for each library. Back up to it from only one computer.

- **S3** requires the HTTPS endpoint, existing bucket, region, Access Key ID and Secret Access Key. Allow listing the backup prefix and reading and writing its objects.
- **WebDAV** requires the HTTPS URL of an existing folder, your username and an app password. Use the final URL without redirects. The server must support Basic authentication, folder listings and creating subfolders.

Choose **Enable and back up**. Tacit switches the automatic backup location after the first successful cloud backup. Private records are included in the encrypted text library. The provider can see backup times, sizes and object names. Your provider’s storage, request and transfer charges apply. Tacit reads back new blocks to verify them. If the provider does not supply reliable version tags, Tacit also reads existing blocks to check them. Stopping cloud backups removes the saved connection on this computer. Cloud versions and local originals remain in place, so backups do not free local disk space.

Local backups use **Tacit Backups** and cloud backups use **tacit-backups**. Keep the entire folder together because restore points share blocks. Older points may contain records deleted later. Tacit updates the conversation segment deletion ledger separately. Network outages can delay this update. If verification fails, let the original computer finish backing up, then select the latest point and use an updated full key backup. Tacit refuses to replace a library with existing history, deletion markers or remote pairings. Legacy full backup bundles can also be restored from a local folder.

### Choose a provider and check backup space

On Mac, Windows and Android, choose the same provider and location when backing up and restoring. You can also enter a custom S3 or WebDAV address. Changing providers clears the account fields.

| Provider | What to enter | Free allowance to check |
| --- | --- | --- |
| [Cloudflare R2](https://developers.cloudflare.com/r2/pricing/) | Cloudflare account ID, bucket and S3 credentials. Tacit fills in the endpoint and region. | 10 GB-month of Standard storage. Requests have separate limits. |
| [Backblaze B2](https://www.backblaze.com/cloud-storage/transaction-pricing) | Bucket region, bucket name, key ID and application key | First 10 GB of storage |
| [InfiniCLOUD](https://infini-cloud.net/en/pricing.html) | Personal WebDAV URL, connection ID and app password | 20 GB of storage. Check the [website sign-in requirement](https://infini-cloud.net/en/support_account_nonactive.html). |
| [Nutstore](https://help.jianguoyun.com/?p=29) | Existing WebDAV folder, username and app password | 1 GB of uploads per month. Downloads and [requests](https://help.jianguoyun.com/?p=2064) are limited separately. |
| [123 Cloud Drive](https://www.123pan.com/faq/?problem=all) | Enable read/write WebDAV. Enter the WebDAV credentials and optionally an existing subfolder. | Check your account for access, transfer and storage limits. |

Estimate the first backup locally before enabling it. For an existing backup, check space to see how much this library uses and how much the next backup may add. Tacit counts shared data once. Check the provider’s account page for your actual allowance, other files and any charges. Warnings do not stop uploads.

Even a short note can change several blocks in the encrypted text library. An increase in backup size does not mean the same recordings were uploaded again.

**Why might an extra backup be kept?** After you stop long-term storage, the most recent backup may no longer include the archive. Tacit keeps the last backup needed to restore it. For example, if there are four backups and you keep the latest one, the preview may offer to remove two. The fourth is kept for the archive. This cleanup leaves the separate archives of phones and linked computers alone.

After stopping long-term storage, select a current backup that includes the type of media you need. Tacit uses its history to check which older recordings and screenshots you can still save. A deletion can make an older point unavailable even if you deleted an unrelated note. Keep the entire backup folder and its key. A missing media page can prevent media recovery while the text is still recoverable.

To remove older backups, choose how many recent backups to keep. The default is three each time and the minimum is one. Preview the count and estimated savings before confirming. **Text, recordings and screenshots available only in removed backups will be lost.** This never deletes your local originals. Tacit needs delete access at the destination and may need to download backup data for verification. Keep the original device online until cleanup finishes. If interrupted, preview again on the original device to find leftover files. If the latest backup cannot be verified, make a new backup to a location with enough space before trying again. Provider version history, trash and incomplete uploads may still use storage. There is no automatic cleanup.

### Back up and restore an Android phone

**Replay a line on the original phone.** When local audio is missing and the line’s position can be verified, use **Play from backup** for direct S3 or WebDAV backups, or **Play from archive** for long-term storage through the main computer. Tacit retrieves just the encrypted audio blocks covering the line, checks them and plays the audio without saving another recording. Cancel at any time or retry from that line after reconnecting. On a new phone, with a single drive file or with an older backup that lacks line positions, use the matching recovery key and export recordings by day.

**Save to your drive or phone**. In **Settings › Cloud backup**, choose **Save encrypted backup file**. Store that file’s unique recovery key separately in a password manager. Choose a drive listed in the system picker, or save to your phone and upload the file yourself. Tacit reads the file back to verify it. Check upload status in the drive app. The file includes private text and recordings within the usual retention period. It leaves automatic backups unchanged.

Choose **Restore from file**, paste the matching key and select the latest `.tacit-phone` file. Phone and desktop files and keys are not interchangeable. A new phone cannot check for deletions made on the original phone after the backup. Older files may still include deleted records. Eligible text syncs to paired computers. A separately exported audio ZIP is unencrypted.

**Daily automatic backups**

Open **Settings › Cloud backup › Back up to your storage**. Choose an existing S3 bucket or WebDAV folder over HTTPS. The phone connects directly, even with the computer off. This is optional and separate from desktop backup and Tacit Sync.

1. Backups include text and unexpired recordings saved on this phone, including private records and audio from private conversations. Copies from other devices, voiceprints, pairing details, credentials and models stay out of the backup.
2. Copy the **phone recovery key** to a password manager, separate from your storage account. Each setup has its own key. The desktop key cannot decrypt phone backups. Choose **Enable and back up** and keep this page open for the first backup. After it succeeds, Android schedules daily backups when connected. Mobile data and provider charges may apply.
3. On the destination phone, choose **Restore from cloud**, enter the original storage details and phone recovery key, and select a date. **Restore text** adds missing records and skips records deleted on this phone. Eligible text syncs to paired computers. **Save recordings as…** writes an **unencrypted ZIP** of WAV files. Choose a date in the phone’s local time to fetch just those cloud recordings. A single phone file still needs a full read. Store it privately. Files are saved outside the recorder and do not reappear in timeline playback.

If audio cleanup is still pending, retry it from today’s timeline. If you started the deletion on a computer, sync the phone with that computer again. The phone pauses new backups that could include the affected recordings. Other text can still sync. Clearing audio alone leaves transcripts and existing restore points in place.

After upgrading from Android 0.32.0 or earlier, you may see **Backups paused** and a time range in **Cloud backup**. Tacit could not verify when the older version first received a cleanup request. It kept recordings in that range to protect audio you may have recorded later. Review them on the timeline and remove only the audio you no longer need. You can back up again once all affected recordings are gone or expire under your existing settings. If you chose to keep them indefinitely, they won’t expire. Shortening retention would also affect unrelated recordings.

If the first backup is interrupted, open **Restore from cloud** on the original phone and enter the same storage details and recovery key. If you see **Withdraw unfinished backup**, confirm to remove that version from the restore list. Encrypted files in storage and copies already restored on other devices remain. Until the original phone reconnects and finishes the withdrawal, another device with the key may still see that backup.

Starting with Android 0.31.0, Tacit uses encrypted text format v2 for cloud backups. After restore, passages marked to stay out of summaries can still be read in the original and remain excluded from summaries. When an edit conflicts with another version, the rejected edit and any later edits based on it remain drafts. Tacit won’t send those drafts or restored private text to a paired computer. The regular export format stays the same. The new app can read older backups, but it cannot recover state those backups never saved. Older apps cannot read v2. Before switching phones, update both phones to 0.31.0 or later and make a new backup on the original phone.

Stopping backups or clearing local storage leaves old cloud objects in place. Stopping removes the saved connection, key and line positions from the phone. Playback by line stops for that backup. With the saved key you can still restore text or export audio by day. When record or segment deletions reach storage, earlier restore points are blocked. An offline phone can delay that update. Let the original phone complete a new backup before switching devices. Keep all objects with the same `tacit-phone-v1-` prefix together.

If a deletion disables the previous restore point and the new backup fails, Tacit reports that no backup is currently available to restore. Resolve any storage space or network problems, then back up again on the original phone.

### Restore original recordings on another Windows computer

An older 64-character Windows master key restores text. It cannot unlock recordings on its own. If you still have access to the original Windows account, copy the key backup again after your first recording. Check that the first line says “含录音密钥” (includes the recording key) and save the entire backup in a password manager. These instructions apply to the original device folder. Legacy full bundles and text-only backups omit audio. Use **Save all media…** for a backup that includes recordings.

To restore the local library and recordings together, quit Tacit on both computers. Keep the originals. Copy the data folder including `history.db`, `secrets.enc` and `audio` into an empty directory on the new computer. Move `master-key.dpapi` and `audio-key.dpapi` out of the copy for safekeeping. Set `RA_DATA_DIR` to the copy. Copy the entire second line from your password manager and run `Get-Clipboard -Raw | bun hub/src/cli.ts keys import-master-key` in PowerShell at the source repository root. This passes the key through standard input. Start Tacit with this directory once the import succeeds. Import stops if a different key already exists.

## Full backup bundles and command-line restore

Use **Settings › Data & Maintenance › Database backup and verification › Database backup** to choose a destination. Tacit atomically creates a new `tacit-backup-…` directory. The bundle contains the encrypted `history.db`, summarization model configuration, encrypted `secrets.enc` when the background service uses it, and a version, timezone, and SHA-256 checksum manifest. It excludes recordings, screenshots, viewer caches, extension code, and plaintext keys. Tacit checks the source before and after copying so a write in progress aborts the backup, and it never overwrites an existing bundle.

The same format is available from the CLI:

```sh
bun hub/src/cli.ts backup create --data-dir <data-directory> --output <new-backup-directory>
bun hub/src/cli.ts backup verify --bundle <backup-directory>
bun hub/src/cli.ts backup restore --bundle <backup-directory> --data-dir <empty-new-data-directory> --key-stdin
```

`verify` without a key checks the package files and checksum manifest. Supplying the current data directory or a key on standard input also decrypts and checks the history database. `restore` only accepts an empty target directory, verifies before writing, and is intended for moving the complete text history to another machine or a self-hosted server. It does not merge two data directories. Restore the Mac Keychain key, Windows root key, or the server’s external root key separately according to that platform’s instructions. Original audio must also be restored from the recording device’s own backup.

Restoring a backup carries over a configured Hub timezone. If the old Hub followed system time, the restored Hub follows the new machine’s timezone. An explicit `TZ` on the new machine takes precedence.

## Export and import your text records

To take your records elsewhere, open **Settings › Data & Maintenance** and click **Export…** in **Data management**. Tacit writes a folder with one Markdown file per day (overview, activities and original passages), a `records.jsonl` file with every text record, a manifest and a short readme. Private records are left out unless you tick **Include private content**. Deleted records, audio, keys and settings are never exported. The export is not encrypted, so keep it somewhere private.

**Import…** on the same row reads a Tacit export folder back. Records you already have or deleted are skipped. A correction must match a verified version in that import. If the original is missing, deleted or conflicting, the correction is withheld. When a history transfer or file import would need to split a session to remove deleted messages, Tacit rejects that record as a whole so an old correction cannot bring the deleted words back.

On Android, open **Settings › Export and import**. The phone exports only its own text records to a ZIP file and can import that file again later.

## Built-in exclusions, Private records & secret blocking

### Automatic capture exclusions

- **Password managers**: Screen capture automatically skips common password managers (such as Apple Passwords, Keychain Access, 1Password, Bitwarden, LastPass, Dashlane, Proton Pass, and on Windows also KeePass, KeePassXC, Enpass, RoboForm, NordPass, and system credential/lock screens). On Windows, Tacit also skips password fields and avoids screenshot text recognition in windows that contain them or in recognized remote desktop and virtual machine windows.
- **App and website exclusions** apply to future screen captures and browser visits on this computer, including subdomains. Open **Settings › Privacy › Exclude apps and websites** or **Settings › Sources › Screen and web** to edit the same list. Resuming capture does not import visits made during the exclusion. Existing records stay searchable. Audio, WeChat and AI sessions have separate controls. For a browser that does not expose its address reliably, exclude the app or pause capture. Active rules are stored locally. After removal, a hash and time range remain to prevent backfill.
- **Private browser windows**: Detected by window title. Because browser titles vary across browsers and languages, some private windows may not be detected—pause Tacit manually before handling sensitive information.
- **Pause anytime**: Use the menu bar left-click panel or shortcut on Mac, or the notification area tray icon on Windows, to pause all capture temporarily without changing your per-source toggles. Starting with Mac 0.36.1 and Windows 0.10.1, Tacit saves new pause periods and skips AI session messages and browser visits from those periods when you resume capture or manually re-read history. Pause periods that older versions never saved cannot be recovered. If Windows shows **Recording status not saved**, select **Retry saving**. Restarting before the save succeeds may import activity from that period.

### Secret redaction

A fragment without the beginning or end of a private key can go undetected. Exclude sensitive apps before recording.

Before any record is written to disk or appended by an AI tool, Tacit scans for known API key, token, and credential patterns and blocks them so they are never stored. Pattern matching cannot recognize every secret format, so avoid pasting credentials into tracked chats or notes.

### Private records

When you mark a record **Private** (`private`), you can still search for it and read it in Tacit on an Admin device. Tacit loads the original into memory for viewing and does not sync it to View-only devices.

Connected AI tools cannot read the title, excerpts, or text. Their searches and timelines skip the record. Even if a tool has an earlier version’s ID, Tacit only tells it that the record is private. To let AI tools read the record, remove the Private designation first.

Tacit also excludes private records from Ask evidence, summaries, daily overviews, project progress, and desktop widgets.

## Deletion, corrections & Run log

### Free up space on this device

**Keep a particular recording.** Before the audio expires, choose **Keep this recording** on the Mac or Windows computer that recorded it, or **Keep just this recording** on Android. If a conversation spans several recordings, check the start and end times. Only the selected recording is kept, and it can include more than the lines on screen. Expiry and space cleanup skip it. After a segment deletion, the remaining parts stay protected. Stopping protection returns all remaining parts to their original deadline. Audio already past that deadline may be removed immediately. You can still delete the recording or clear all original audio.

**Record an interview on Android.** With daily recording on, tap **Start interview**. Get everyone's permission and choose whether to **Keep this audio indefinitely on this phone**. Switching recording modes may cause a short gap. Interviews end after 60 minutes or on interruption. If you separately enable **Keep future interviews I start**, you can still change the choice each time. Turning it off leaves previous choices intact. Daily recordings, calls, meetings and existing recordings keep their usual deadlines. The default is still seven days.

Keeping audio for local playback uses space. It does not extend transcription, speaker recognition or backup coverage. Back up and verify an independent copy within your usual retention period.

On Mac, open **Settings › General › Free up space on this Mac**. On Windows, open **Settings › General › Free up space on this computer**. On Android, open **Settings › Free up space**. Expand the storage total to see the files in Tacit’s data directory by category, including models in use, history, recordings and imported files. Imported images, audio and videos appear separately from recordings and aren't removed when you clear recordings. The app itself and backups stored elsewhere are excluded. When present, **Recordings made while connected to another computer** appear separately. They count toward storage on this device and are excluded from its automatic backups. The cleanup section lists the estimated space you can free for each item.

- You can clear the viewing cache and download it again the next time this device syncs.
- You can remove an unused optional transcription model separately. The selected installation and models in use stay on the device. After an interrupted removal, you can review and remove a verified leftover copy even if you have reinstalled that model. Recordings and transcripts stay intact.
- On Mac and Windows, Tacit checks for temporary files left by interrupted model downloads and compression. It can remove those files automatically after an hour of inactivity. This leaves installed models intact. Removing an installed model yourself means you will need to download it again to use it.
- To delete original audio from this device, review the size and confirm separately. Only recordings with saved transcripts are eligible. You can still read the transcripts. Tacit skips recordings in progress, audio awaiting transcription or a retry, and recordings you chose to keep. Removed files can no longer provide playback or transcription. An independent backup may still offer recovery.

Checking storage and removing models do not upload audio or screenshots or change retention periods. Freeing space on a device leaves existing independent backups intact.

**Before returning to a Mac version that cannot read packed recordings**, back up your data and keys, then stop capture and transcription. Use the newer app’s `Contents/MacOS/ra-audio-worker --unpack-audio <data-directory>` to restore the original layout for recordings on this Mac, including those made while connected to other computers. Allow extra disk space. Wait for a successful exit with `failed=0` before replacing the app. If a deletion is pending, let the newer version finish it and retry.

On Android, when you use Fast transcription, you can also remove the downloaded Precise model here. Your recordings, transcripts, and offline Fast transcription stay available. Next time you need Precise, Tacit asks before downloading about 1.88 GB. A temporary model downloaded for a single conversation is removed when the task ends. Selecting Precise as the default keeps the model on the phone for offline use.

On Android, Tacit tries lossless FLAC compression before encrypting new recordings on the phone. While charging, it checks older recordings in batches, including files already compressed with FLAC. It replaces a local file only if the new file saves space and every decoded sample matches the original. Transcripts, expiry dates and cloud backups stay unchanged.

Android compresses the encrypted timeline cache and offline search index. On Android 11 or later, Tacit also checks the fast transcription and speaker models against known files and compresses matching models without changing their contents. A cold start may take longer. Offline use needs no new download.

**Before returning to an older Android version**, open **Settings › Original audio retention › Restore for older versions** in the newer app. Stop recording and playback, leave the page open and wait for **Restored**. Restoring needs extra space. If interrupted, retry in the newer version. It keeps saving new recordings in the older format until you select **Resume lossless compression**. This tool restores local recordings and speech models. After a downgrade, the timeline cache may need to sync again from the computer. Do not uninstall the app, as that would delete your data.

### True deletion

A hub administrator can choose **Delete recent records** (under **Settings › Privacy**, or in the pause menu of the sidebar, the Mac menu bar panel, and the Windows tray panel) and select the last 15 minutes, 1 hour or 3 hours. The preview shows the exact period and number of records across all devices, including corrections. Overlapping records are deleted in full. If the selection changes before confirmation, review the new preview. Records that have yet to sync can arrive later. Existing backup copies are separate.

On an Android phone, **Delete recent recordings** in Settings removes the last 15 minutes, 1 hour or 3 hours of that phone's recordings and transcripts, including audio waiting to be transcribed and the part being recorded now. The connected computer deletes its copy at the next sync. Computers the phone was paired with before keep theirs.

Deleting a record in Tacit permanently deletes its content from the database:

- The database keeps a deletion marker without the original text. For built-in AI sessions, Tacit also checks the session, time and message fingerprints when rebuilding lost import progress. Overlapping messages that cannot be distinguished from deleted ones are skipped. With older deletion markers, this can include previously unseen messages from the same session and hour before deletion. Copies in the original app and existing backups are unaffected.
- While rebuilding built-in session history, Tacit checks existing originals too, to avoid making public copies of conversations you marked private. QwenWork's local stores and Copilot snapshots with updated completion times may lack common message IDs. When times or older markers are ambiguous, a separate repetition of the same words can be skipped.
- Affected summaries, task details, and the **Now** cache are withdrawn immediately until regenerated from remaining records.
- Deletions sync bidirectionally to paired devices; online devices clear pushed summaries immediately, while offline devices clear them the next time they connect.
- To limit accidental mass deletion from remote devices, remote deletions of records created on *other* devices are capped at 200 per minute and 1,000 per 24 hours (deleting a device's own records or deleting locally on the Mac hosting the background service has no such limit).

### Keep the original and exclude it from summaries

A Hub administrator can exclude a timeline segment from summarization: right-click the segment, or expand it and look at the bottom row, then choose **Remove from summaries…**. Check which originals the segment contains before confirming. An original shared by several segments is excluded wherever it was used. Tacit withdraws the summaries that used it and skips it when building new summaries. You can still open the original in History. An AI tool that already has access can still search for it and read it.

You can also exclude one of the phone's own recordings on Android: open the conversation and choose **Remove from summaries…** at the end. Connected computers learn about it after the next sync.

Android also applies this choice to conversation summaries written on the phone. After syncing directly or through the mailbox, the phone removes summaries that used the excluded transcript and skips any conversation that contains it. A model response still in progress when the phone receives the change is discarded. Until an offline phone syncs, it may still show or create a summary. The original transcript keeps its existing access permissions.

If the phone sends that transcript to a new Hub, the exclusion travels with it. An older Hub must be upgraded before it can receive the excluded transcript. Other eligible transcripts continue to sync.

### Mark a passage you want to find again

Select text in a public original on Mac or Windows and mark the passage. Open it from Search to read the selected version, including after a later correction changes the wording. The mark refers to that version and selection. Making the original private or deleting it removes the mark. Removing a mark keeps the original.

**Keep a sentence from your screen.** Screen text and its marks still expire after 48 hours. On a computer using its local library, choose **Select a quote › Save excerpt** and review the selection and source. Find it later by keyword or in **Search › Excerpts**. Only the confirmed words and their source are saved. This does not keep the entire screen text or a screenshot. Deleting the excerpt keeps the original. Deleting the original or making it private also removes the excerpt.

**Add a later decision to a conversation.** Select a passage in the transcript and choose **Quote in a note**. Your writing and the reference appear separately. After a correction, you can locate the quoted version, switch to the current transcript or copy the words with their source. Replay is available only when Tacit can verify the recording and line timing. Removing the reference, deleting the source or making it private keeps your own note.

Excerpts and note links stay in the local library and its encrypted backups. They are unavailable to paired devices and AI tools. Text you type in a note follows the usual note settings. When moving computers, use the latest complete backup and your separately saved full key backup. Tacit blocks a restore point known to predate a deletion or withdrawal. An old file and its matching old key cannot rule out later deletions. Tacit hides excerpts and links if it lacks evidence to check them. Keep offline copies and prior exports secure.

### Run log retention

**Settings › Data & Maintenance › Run log** shows model summary runs, AI tool reads, and background operations. Model inputs, outputs, and project progress snapshots are stored encrypted locally for **7 days** and expire automatically. Deleting any original record clears all stored Run log bodies in the same transaction while keeping content-free metadata.

Your Hub keeps encrypted operation events for up to **30 days**. They contain times, steps, counters, error categories, and opaque IDs. Routine automated queries that succeed without anomalies or links to other records expire after **24 hours**, including queries made before the upgrade. Retention stays the same for failures, retries, audio processing, AI read audits, and your records. Under **Report a problem**, choose a time range and operation type, preview the metadata, and decide whether to copy it. The report expires with its oldest evidence. You control any copies you share.

## Local data location & sharing diagnostics safely

Tacit stores its data under `~/Library/Application Support/tacit/` on Mac and `%LOCALAPPDATA%\tacit-data` on Windows. Nothing is written into your source repositories.

When reporting an issue, use **Settings › Data & Maintenance › Diagnostics › Preview and copy…**. Diagnostics include versions, component states, counters, and fixed error categories. They exclude record text, titles, search terms, project names, and raw error details. Never share your data directory, key backup, original audio, or screenshots containing private information.
